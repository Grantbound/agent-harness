import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import type { ChatMessage, LanguageModel } from '@grantbound/harness-engine';
import { HarnessSessionController } from '../src/controller.js';
import { startHarnessServer } from '../src/http.js';

const execFileAsync = promisify(execFile);

let suiteCfgDir = '';
let suitePrevCfgDir: string | undefined;

before(async () => {
  suiteCfgDir = join(tmpdir(), `harness-srv-w3-http-cfg-${randomUUID()}`);
  await mkdir(suiteCfgDir, { recursive: true });
  suitePrevCfgDir = process.env.GRANTBOUND_CONFIG_DIR;
  process.env.GRANTBOUND_CONFIG_DIR = suiteCfgDir;
});

after(async () => {
  if (suitePrevCfgDir === undefined) delete process.env.GRANTBOUND_CONFIG_DIR;
  else process.env.GRANTBOUND_CONFIG_DIR = suitePrevCfgDir;
  if (suiteCfgDir) await rm(suiteCfgDir, { recursive: true, force: true });
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = join(tmpdir(), `${prefix}-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  return dir;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  assert.fail('Timed out waiting for condition');
}

function makeMockModel(responder?: (messages: ChatMessage[]) => string): LanguageModel {
  return {
    modelName: 'mock-wave3-model',
    async complete(messages) {
      const lastUser = [...messages].reverse().find(m => m.role === 'user');
      const content = typeof lastUser?.content === 'string' ? lastUser.content : '';
      const text = responder ? responder(messages) : `Mock reply to: ${content}`;
      return {
        text,
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 120, outputTokens: 45 },
      };
    },
  };
}

async function initGitRepo(dir: string): Promise<void> {
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'wave3@test.local'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'Wave3 Test'], { cwd: dir });
  await writeFile(join(dir, 'README.md'), '# Wave 3 Repo\nline 2\nline 3\n', 'utf8');
  await writeFile(join(dir, 'app.ts'), 'export function computeScore(x: number): number {\n  return x * 2;\n}\n', 'utf8');
  await execFileAsync('git', ['add', '.'], { cwd: dir });
  await execFileAsync('git', ['commit', '-m', 'Initial commit'], { cwd: dir });
}

test('Wave 3 HTTP security: auth enforcement, Origin rejection, Studio vs API CSP, daemon status, MCP snippet, and remote pairing', async () => {
  const root = await makeTempDir('harness-w3-http-sec');
  const staticDir = await makeTempDir('harness-w3-static');
  await writeFile(join(staticDir, 'index.html'), '<!doctype html><html><body>Studio</body></html>', 'utf8');

  const controller = await HarnessSessionController.create({
    workspaceDir: root,
    approvalMode: 'ask',
    startScheduler: false,
  });
  const token = 'wave3-super-secret-bearer-token-9999';
  const srv = await startHarnessServer(controller, {
    port: 0,
    authToken: token,
    staticDir,
  });

  try {
    // 1. All Wave 3 endpoints require auth when authToken is set
    for (const [method, path] of [
      ['GET', '/api/inbox'],
      ['GET', '/api/workspace/tree'],
      ['PUT', '/api/workspace/file'],
      ['GET', '/api/workspace/search?q=hello'],
      ['GET', '/api/workspace/trust'],
      ['GET', '/api/usage'],
      ['GET', '/api/questions'],
      ['GET', '/api/git/status'],
      ['GET', '/api/subagent-runs/hierarchy'],
      ['GET', '/api/browser/state'],
      ['GET', '/api/preview/ports'],
      ['GET', '/api/terminals'],
      ['GET', '/api/bg-tasks'],
      ['GET', '/api/automations'],
      ['GET', '/api/lsp/diagnostics'],
      ['GET', '/api/hooks'],
      ['GET', '/api/rules'],
      ['GET', '/api/skills/scoped'],
      ['GET', '/api/swarm/messages'],
      ['GET', '/api/connectors/catalog'],
      ['GET', '/api/mcp/snippet'],
      ['GET', '/api/daemon/status'],
      ['GET', '/api/remote/pairing'],
    ] as const) {
      const res = await fetch(`${srv.url}${path}`, { method });
      assert.equal(res.status, 401, `Expected 401 for unauthenticated ${method} ${path}`);
    }

    // 2. Cross-port Origin rejected on Wave 3 endpoints
    const badOriginRes = await fetch(`${srv.url}/api/inbox`, {
      headers: {
        authorization: `Bearer ${token}`,
        origin: `http://localhost:${srv.port + 1}`,
      },
    });
    assert.equal(badOriginRes.status, 403);

    // 3. API route keeps X-Frame-Options: DENY and strict script-src without frame-src loosening
    const apiRes = await fetch(`${srv.url}/api/inbox`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(apiRes.status, 200);
    assert.equal(apiRes.headers.get('x-frame-options'), 'DENY');
    const apiCsp = apiRes.headers.get('content-security-policy') ?? '';
    assert.match(apiCsp, /script-src 'self'/);
    assert.doesNotMatch(apiCsp, /frame-src/);

    // 4. Studio static HTML allows localhost preview & srcdoc iframes while keeping script-src 'self' and X-Frame-Options: DENY
    const studioRes = await fetch(`${srv.url}/`);
    assert.equal(studioRes.status, 200);
    assert.equal(studioRes.headers.get('x-frame-options'), 'DENY');
    const studioCsp = studioRes.headers.get('content-security-policy') ?? '';
    assert.match(studioCsp, /script-src 'self'/);
    assert.match(studioCsp, /img-src 'self' data: blob:/);
    assert.match(studioCsp, /frame-src 'self' http:\/\/127\.0\.0\.1:\* http:\/\/localhost:\*;/);
    assert.doesNotMatch(studioCsp, /frame-src[^;]*\b(?:data:|blob:)/);
    assert.match(studioCsp, /frame-ancestors 'none'/);

    // 5. GET /api/mcp/snippet uses actual bound port
    const snippetRes = await fetch(`${srv.url}/api/mcp/snippet`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(snippetRes.status, 200);
    const snippet = (await snippetRes.json()) as {
      command: string;
      args: string[];
      url: string;
      claudeDesktopJson: Record<string, unknown>;
      cursorJson: Record<string, unknown>;
    };
    assert.equal(snippet.command, 'grantbound');
    assert.equal(snippet.url, `http://127.0.0.1:${srv.port}/mcp`);
    assert.ok(snippet.claudeDesktopJson.mcpServers);
    assert.ok(snippet.cursorJson.mcpServers);

    // 6. GET /api/daemon/status returns service template without leaking auth token
    const daemonRes = await fetch(`${srv.url}/api/daemon/status`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(daemonRes.status, 200);
    const daemon = (await daemonRes.json()) as {
      platform: string;
      manager: string;
      unitPath: string;
      template: string;
      installHint: string;
      uninstallHint: string;
    };
    assert.ok(daemon.unitPath.length > 0);
    assert.ok(daemon.template.includes(String(srv.port)));
    assert.equal(daemon.template.includes(token), false, 'Daemon template must not leak live authToken');

    // 7. GET /api/remote/pairing returns bound URL, LAN addresses, and masked token hint (never raw token)
    const pairingRes = await fetch(`${srv.url}/api/remote/pairing`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(pairingRes.status, 200);
    const pairing = (await pairingRes.json()) as {
      url: string;
      port: number;
      loopbackOnly: boolean;
      lanAddresses: string[];
      lanUrls: string[];
      authRequired: boolean;
      tokenHint: { configured: boolean; hint: string | null; length: number };
    };
    assert.equal(pairing.url, `http://127.0.0.1:${srv.port}`);
    assert.equal(pairing.port, srv.port);
    assert.equal(pairing.loopbackOnly, true);
    assert.equal(pairing.authRequired, true);
    assert.equal(pairing.tokenHint.configured, true);
    assert.equal(pairing.tokenHint.length, token.length);
    assert.equal(pairing.tokenHint.hint?.includes('...'), true);
    assert.equal(JSON.stringify(pairing).includes(token), false, 'Pairing response must not leak raw authToken');
  } finally {
    await srv.close();
    controller.close();
    await rm(root, { recursive: true, force: true });
    await rm(staticDir, { recursive: true, force: true });
  }
});

test('Wave 3 HTTP: Inbox, Workspace tree/write/search/trust, Usage, Session Ergonomics, Plan/Comments/Steps, and AskUser', async () => {
  const root = await makeTempDir('harness-w3-http-sess');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'alpha.ts'), 'export const alpha = 1;\n', 'utf8');

  const controller = await HarnessSessionController.create({
    workspaceDir: root,
    approvalMode: 'autonomous',
    model: makeMockModel(msgs => {
      const last = [...msgs].reverse().find(m => m.role === 'user');
      const txt = typeof last?.content === 'string' ? last.content : '';
      if (txt.includes('side-q')) return 'Side answer: alpha equals 1.';
      return `Processed: ${txt}`;
    }),
    startScheduler: false,
  });
  const srv = await startHarnessServer(controller, { port: 0 });
  const jsonHeaders = { 'content-type': 'application/json' };

  try {
    // Inbox
    const inboxRes = await fetch(`${srv.url}/api/inbox`);
    assert.equal(inboxRes.status, 200);
    const inbox = (await inboxRes.json()) as Record<string, unknown>;
    assert.ok(Array.isArray(inbox.pendingApprovals));
    assert.ok(Array.isArray(inbox.pendingQuestions));
    assert.ok(Array.isArray(inbox.runningSessionIds));

    // Workspace tree
    const treeRes = await fetch(`${srv.url}/api/workspace/tree?maxDepth=3&maxEntries=100`);
    assert.equal(treeRes.status, 200);
    const treeData = (await treeRes.json()) as { tree: Array<{ name: string; kind: string }> };
    assert.ok(treeData.tree.some(n => n.name === 'src' && n.kind === 'dir'));

    // Governed workspace file write + internal path denial
    const writeRes = await fetch(`${srv.url}/api/workspace/file`, {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({ path: 'src/beta.ts', content: 'export const beta = 2;\n' }),
    });
    assert.equal(writeRes.status, 200);
    const writeData = (await writeRes.json()) as { path: string; bytesWritten: number; receipt: { status: string } };
    assert.equal(writeData.path, 'src/beta.ts');
    assert.equal(writeData.receipt.status, 'succeeded');
    assert.equal(await readFile(join(root, 'src', 'beta.ts'), 'utf8'), 'export const beta = 2;\n');

    const deniedWriteRes = await fetch(`${srv.url}/api/workspace/file`, {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({ path: '.harness/evil.txt', content: 'nope' }),
    });
    assert.equal(deniedWriteRes.status, 403);

    // Workspace trust toggle
    const trustInitial = (await (await fetch(`${srv.url}/api/workspace/trust`)).json()) as { trusted: boolean };
    assert.equal(trustInitial.trusted, false);
    const trustSet = (await (await fetch(`${srv.url}/api/workspace/trust`, {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({ trusted: true }),
    })).json()) as { trusted: boolean };
    assert.equal(trustSet.trusted, true);

    // Run a multi-turn session
    const s1Start = (await (await fetch(`${srv.url}/api/sessions`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ prompt: 'First unique-zephyr turn' }),
    })).json()) as { sessionId: string };
    const sid = s1Start.sessionId;
    await waitFor(() => !controller.isSessionRunning(sid));

    await fetch(`${srv.url}/api/sessions/${sid}/message`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ prompt: 'Second turn message' }),
    });
    await waitFor(() => !controller.isSessionRunning(sid));

    // Full-text search & usage
    const searchRes = (await (await fetch(`${srv.url}/api/workspace/search?q=unique-zephyr`)).json()) as {
      results: Array<{ sessionId: string }>;
    };
    assert.ok(searchRes.results.some(r => r.sessionId === sid));

    const wsUsageRes = await fetch(`${srv.url}/api/usage`);
    assert.equal(wsUsageRes.status, 200);
    const sessUsageRes = await fetch(`${srv.url}/api/sessions/${sid}/usage`);
    assert.equal(sessUsageRes.status, 200);
    const sessUsage = (await sessUsageRes.json()) as { sessionId: string; usage: unknown };
    assert.equal(sessUsage.sessionId, sid);

    // ATIF export
    const atifRes = await fetch(`${srv.url}/api/sessions/${sid}/atif?download=1`);
    assert.equal(atifRes.status, 200);
    assert.match(atifRes.headers.get('content-disposition') ?? '', /attachment; filename="session-/);
    const atif = (await atifRes.json()) as { schema_version: string; steps: unknown[] };
    assert.ok(typeof atif.schema_version === 'string');
    assert.ok(atif.steps.length >= 2);

    // Steer
    const steerRes = await fetch(`${srv.url}/api/sessions/${sid}/steer`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ text: 'Focus on tests first' }),
    });
    assert.equal(steerRes.status, 200);
    const steerData = (await steerRes.json()) as { queued: boolean; pendingCount: number };
    assert.equal(steerData.queued, true);
    assert.equal(steerData.pendingCount, 1);

    // Side-question (/btw) without mutating session history
    const detailBeforeSide = (await (await fetch(`${srv.url}/api/sessions/${sid}`)).json()) as { events: unknown[] };
    const sideRes = await fetch(`${srv.url}/api/sessions/${sid}/side-question`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ question: 'side-q what is alpha?' }),
    });
    assert.equal(sideRes.status, 200);
    const sideData = (await sideRes.json()) as { answer: string };
    assert.match(sideData.answer, /alpha equals 1/);
    const detailAfterSide = (await (await fetch(`${srv.url}/api/sessions/${sid}`)).json()) as { events: unknown[] };
    assert.equal(detailAfterSide.events.length, detailBeforeSide.events.length);

    // Fork at specific message index vs full fork
    const forkAtRes = await fetch(`${srv.url}/api/sessions/${sid}/fork`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ upToMessageIndex: 1, title: 'Forked at 1' }),
    });
    assert.equal(forkAtRes.status, 201);
    const forkAtData = (await forkAtRes.json()) as { sessionId: string; copiedCount: number };
    assert.ok(forkAtData.sessionId && forkAtData.sessionId !== sid);
    assert.equal(forkAtData.copiedCount, 2);

    const fullForkRes = await fetch(`${srv.url}/api/sessions/${sid}/fork`, { method: 'POST' });
    assert.equal(fullForkRes.status, 201);

    // Compact on forked session
    const compactRes = await fetch(`${srv.url}/api/sessions/${forkAtData.sessionId}/compact`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ fromIndex: 0, upToIndex: 1 }),
    });
    assert.equal(compactRes.status, 200);
    const compactData = (await compactRes.json()) as { compactedCount: number; remainingCount: number };
    assert.equal(compactData.compactedCount, 2);
    assert.equal(compactData.remainingCount, 1);

    // Rewind
    const rewindRes = await fetch(`${srv.url}/api/sessions/${sid}/rewind`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ upToMessageIndex: 1, revertFiles: false }),
    });
    assert.equal(rewindRes.status, 200);

    // Edit & regenerate
    const editRegenRes = await fetch(`${srv.url}/api/sessions/${sid}/edit-regenerate`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ messageIndex: 0, content: 'Edited first prompt' }),
    });
    assert.equal(editRegenRes.status, 202);
    await waitFor(() => !controller.isSessionRunning(sid));

    // Session worktree bind & clear
    const wtDir = join(root, 'wt-fake');
    await mkdir(wtDir, { recursive: true });
    const putWtRes = await fetch(`${srv.url}/api/sessions/${sid}/worktree`, {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({ worktreePath: wtDir }),
    });
    assert.equal(putWtRes.status, 200);
    const getWtRes = (await (await fetch(`${srv.url}/api/sessions/${sid}/worktree`)).json()) as { worktreePath: string | null };
    assert.equal(getWtRes.worktreePath, await realpath(wtDir));

    // Plan CRUD + comments + approve (in plan mode -> restores prior mode!)
    const modeRes = await fetch(`${srv.url}/api/policies/mode`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ mode: 'plan', sessionId: sid }),
    });
    assert.equal(modeRes.status, 200);

    const savePlanRes = await fetch(`${srv.url}/api/sessions/${sid}/plan`, {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({
        title: 'Wave 3 Plan',
        markdown: '# Plan\n1. Build routes\n2. Test routes\n',
        status: 'awaiting_approval',
      }),
    });
    assert.equal(savePlanRes.status, 200);
    const fetchedPlan = (await (await fetch(`${srv.url}/api/sessions/${sid}/plan`)).json()) as {
      plan: { title: string; status: string } | null;
    };
    assert.equal(fetchedPlan.plan?.title, 'Wave 3 Plan');

    const commentRes = await fetch(`${srv.url}/api/sessions/${sid}/plan/comments`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ lineStart: 2, body: 'Add auth checks too' }),
    });
    assert.equal(commentRes.status, 201);
    const { comment } = (await commentRes.json()) as { comment: { id: string; resolved: boolean } };
    assert.equal(comment.resolved, false);

    const resolveCommentRes = await fetch(`${srv.url}/api/sessions/${sid}/plan/comments/${comment.id}`, {
      method: 'PATCH',
      headers: jsonHeaders,
      body: JSON.stringify({ resolved: true }),
    });
    assert.equal(resolveCommentRes.status, 200);
    const resolvedData = (await resolveCommentRes.json()) as { comment: { resolved: boolean } };
    assert.equal(resolvedData.comment.resolved, true);

    const approvePlanRes = await fetch(`${srv.url}/api/sessions/${sid}/plan/approve`, { method: 'POST' });
    assert.equal(approvePlanRes.status, 200);
    const approvedData = (await approvePlanRes.json()) as { plan: { status: string }; approvalMode: string };
    assert.equal(approvedData.plan.status, 'approved');
    assert.notEqual(approvedData.approvalMode, 'plan');

    // Steps
    const stepsRes = await fetch(`${srv.url}/api/sessions/${sid}/steps`);
    assert.equal(stepsRes.status, 200);

    // AskUser: answer + skip
    const askPromise = controller.askUserManager.ask(sid, {
      questions: [{ id: 'q1', question: 'Pick DB?', options: ['SQLite', 'Postgres'] }],
    });
    const listQ = (await (await fetch(`${srv.url}/api/questions?sessionId=${sid}`)).json()) as {
      questions: Array<{ id: string }>;
    };
    assert.equal(listQ.questions.length, 1);
    const qId = listQ.questions[0]!.id;
    const ansRes = await fetch(`${srv.url}/api/questions/${qId}/answer`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ answers: { q1: 'SQLite' } }),
    });
    assert.equal(ansRes.status, 200);
    const askOut = await askPromise;
    assert.equal(askOut.status, 'answered');
    assert.equal(askOut.answers.q1, 'SQLite');

    const skipPromise = controller.askUserManager.ask(sid, {
      questions: [{ id: 'q2', question: 'Optional note?', options: [] }],
    });
    const listQ2 = (await (await fetch(`${srv.url}/api/questions`)).json()) as { questions: Array<{ id: string }> };
    const skipRes = await fetch(`${srv.url}/api/questions/${listQ2.questions[0]!.id}/skip`, { method: 'POST' });
    assert.equal(skipRes.status, 200);
    assert.equal((await skipPromise).status, 'skipped');

    const missingQRes = await fetch(`${srv.url}/api/questions/nonexistent/skip`, { method: 'POST' });
    assert.equal(missingQRes.status, 404);
  } finally {
    await srv.close();
    controller.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Wave 3 HTTP: Git operations and Worktree lifecycle', async () => {
  const root = await makeTempDir('harness-w3-http-git');
  await initGitRepo(root);

  const controller = await HarnessSessionController.create({
    workspaceDir: root,
    approvalMode: 'autonomous',
    startScheduler: false,
  });
  const srv = await startHarnessServer(controller, { port: 0 });
  const jsonHeaders = { 'content-type': 'application/json' };

  try {
    // Status & branches
    const statusRes = await fetch(`${srv.url}/api/git/status`);
    assert.equal(statusRes.status, 200);
    const status = (await statusRes.json()) as { branch: string; clean: boolean };
    assert.equal(status.clean, true);
    assert.equal(status.branch, 'main');

    const branchesRes = (await (await fetch(`${srv.url}/api/git/branches`)).json()) as {
      branches: Array<{ name: string; current: boolean }>;
    };
    assert.ok(branchesRes.branches.some(b => b.name === 'main' && b.current));

    // Checkout new branch
    const checkoutRes = await fetch(`${srv.url}/api/git/checkout`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ name: 'feat/wave3-http', create: true }),
    });
    assert.equal(checkoutRes.status, 200);

    // Edit file, diff, stage, unstage, stage-hunk, commit
    await writeFile(join(root, 'README.md'), '# Wave 3 Repo\nline 2 modified\nline 3\n', 'utf8');
    const diffRes = (await (await fetch(`${srv.url}/api/git/diff?scope=uncommitted`)).json()) as {
      files: Array<{ path: string; rawPatch: string }>;
    };
    const readmeDiff = diffRes.files.find(f => f.path === 'README.md');
    assert.ok(readmeDiff);

    assert.equal(
      (await fetch(`${srv.url}/api/git/stage`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ paths: ['README.md'] }),
      })).status,
      200,
    );
    const stagedDiff = (await (await fetch(`${srv.url}/api/git/diff?scope=staged`)).json()) as {
      files: Array<{ path: string }>;
    };
    assert.ok(stagedDiff.files.some(f => f.path === 'README.md'));

    assert.equal(
      (await fetch(`${srv.url}/api/git/unstage`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ paths: ['README.md'] }),
      })).status,
      200,
    );

    assert.equal(
      (await fetch(`${srv.url}/api/git/stage-hunk`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ patch: readmeDiff.rawPatch }),
      })).status,
      200,
    );
    const commitRes = await fetch(`${srv.url}/api/git/commit`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ message: 'feat: update readme via HTTP' }),
    });
    assert.equal(commitRes.status, 200);

    // Discard dirty edit
    await writeFile(join(root, 'README.md'), 'dirty edit\n', 'utf8');
    assert.equal(
      (await fetch(`${srv.url}/api/git/discard`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ paths: ['README.md'] }),
      })).status,
      200,
    );
    assert.match(await readFile(join(root, 'README.md'), 'utf8'), /line 2 modified/);

    // Switch back to main before worktree create/merge/delete
    await fetch(`${srv.url}/api/git/checkout`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ name: 'main' }),
    });

    // Worktree create, list, commit inside worktree, merge (with removeAfter)
    const wtCreateRes = await fetch(`${srv.url}/api/git/worktrees`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ slug: 'wt-merge-test', branch: 'wt-merge-branch' }),
    });
    assert.equal(wtCreateRes.status, 201);
    const wt = (await wtCreateRes.json()) as { path: string; branch: string };
    assert.ok(wt.path);

    const wtListRes = (await (await fetch(`${srv.url}/api/git/worktrees`)).json()) as {
      worktrees: Array<{ path: string }>;
    };
    assert.ok(wtListRes.worktrees.some(w => w.path === wt.path));

    await writeFile(join(wt.path, 'worktree-file.txt'), 'from worktree\n', 'utf8');
    await execFileAsync('git', ['add', 'worktree-file.txt'], { cwd: wt.path });
    await execFileAsync('git', ['commit', '-m', 'add worktree file'], { cwd: wt.path });

    const mergeRes = await fetch(`${srv.url}/api/git/worktrees/merge`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ path: wt.path, targetBranch: 'main', squash: true, removeAfter: true }),
    });
    assert.equal(mergeRes.status, 200);
    const mergeData = (await mergeRes.json()) as { merged: boolean; strategy: string };
    assert.equal(mergeData.merged, true);
    assert.equal(mergeData.strategy, 'squash');

    // Second worktree + DELETE
    const wt2Res = await fetch(`${srv.url}/api/git/worktrees`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ slug: 'wt-del-test', branch: 'wt-del-branch' }),
    });
    assert.equal(wt2Res.status, 201);
    const wt2 = (await wt2Res.json()) as { path: string };

    const delWtRes = await fetch(`${srv.url}/api/git/worktrees`, {
      method: 'DELETE',
      headers: jsonHeaders,
      body: JSON.stringify({ path: wt2.path, force: true, deleteBranch: true }),
    });
    assert.equal(delWtRes.status, 200);
    const delWtData = (await delWtRes.json()) as { removed: boolean };
    assert.equal(delWtData.removed, true);
  } finally {
    await srv.close();
    controller.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Wave 3 HTTP: Subagents Extended, Browser/Preview, Terminals, BgTasks, Automations, Code Intel, Hooks, Rules, Scoped Skills, Swarm, Connectors, Secrets Import, and Config Knobs', async () => {
  const root = await makeTempDir('harness-w3-http-ops');
  await initGitRepo(root);
  // Seed a workspace skill with a resource file
  await mkdir(join(root, '.harness', 'skills', 'demo-skill', 'references'), { recursive: true });
  await writeFile(
    join(root, '.harness', 'skills', 'demo-skill', 'SKILL.md'),
    '---\nname: demo-skill\ndescription: Demo skill for HTTP tests\n---\nUse references/guide.md\n',
    'utf8',
  );
  await writeFile(
    join(root, '.harness', 'skills', 'demo-skill', 'references', 'guide.md'),
    '# Demo Guide\nHello resource!\n',
    'utf8',
  );

  const controller = await HarnessSessionController.create({
    workspaceDir: root,
    approvalMode: 'autonomous',
    model: makeMockModel(() => 'Subagent/automation mock complete.'),
    startScheduler: false,
  });
  const srv = await startHarnessServer(controller, { port: 0 });
  const jsonHeaders = { 'content-type': 'application/json' };

  try {
    // 1. Subagents Extended (launch, hierarchy, transcript, message/resume)
    const launchRes = await fetch(`${srv.url}/api/subagent-runs/launch`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ name: 'researcher', goal: 'Inspect app.ts' }),
    });
    assert.equal(launchRes.status, 202);
    const { run } = (await launchRes.json()) as { run: { runId: string; status: string } };
    assert.ok(run.runId);

    // Wait for subagent to complete
    await waitFor(() => {
      const latest = controller.getSubagentRun(run.runId);
      return Boolean(latest && latest.status !== 'running');
    });

    const hierRes = await fetch(`${srv.url}/api/subagent-runs/hierarchy`);
    assert.equal(hierRes.status, 200);
    const hier = (await hierRes.json()) as { hierarchy: Array<{ run: { runId: string } }> };
    assert.ok(hier.hierarchy.some(n => n.run.runId === run.runId));

    const transcriptRes = await fetch(`${srv.url}/api/subagent-runs/${run.runId}/transcript`);
    assert.equal(transcriptRes.status, 200);
    const transcript = (await transcriptRes.json()) as { run: { runId: string }; events: unknown[] };
    assert.equal(transcript.run.runId, run.runId);

    const msgSubRes = await fetch(`${srv.url}/api/subagent-runs/${run.runId}/message`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ message: 'Follow up on computeScore' }),
    });
    assert.equal(msgSubRes.status, 200);
    const msgSub = (await msgSubRes.json()) as { mode: string; run: { runId: string } };
    assert.ok(msgSub.mode === 'resumed' || msgSub.mode === 'steered');
    await waitFor(() => {
      const latest = controller.getSubagentRun(msgSub.run.runId);
      return Boolean(latest && latest.status !== 'running');
    });

    // 2. Browser state/control & Preview ports probe
    const browserStateRes = await fetch(`${srv.url}/api/browser/state`);
    assert.equal(browserStateRes.status, 200);
    const controlRes = await fetch(`${srv.url}/api/browser/control`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ active: true }),
    });
    assert.equal(controlRes.status, 200);
    const controlData = (await controlRes.json()) as { state: { status: string } };
    assert.equal(controlData.state.status, 'human_control');

    const previewRes = await fetch(`${srv.url}/api/preview/ports?ports=${srv.port}`);
    assert.equal(previewRes.status, 200);
    const previewData = (await previewRes.json()) as { ports: Array<{ port: number }> };
    assert.ok(previewData.ports.some(p => p.port === srv.port));

    // 3. Terminals lifecycle
    const termCreateRes = await fetch(`${srv.url}/api/terminals`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ title: 'Test Shell', cols: 80, rows: 24 }),
    });
    assert.equal(termCreateRes.status, 201);
    const { terminal } = (await termCreateRes.json()) as { terminal: { id: string } };
    assert.ok(terminal.id);

    const termListRes = (await (await fetch(`${srv.url}/api/terminals`)).json()) as { terminals: Array<{ id: string }> };
    assert.ok(termListRes.terminals.some(t => t.id === terminal.id));

    assert.equal(
      (await fetch(`${srv.url}/api/terminals/${terminal.id}/resize`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ cols: 100, rows: 30 }),
      })).status,
      200,
    );
    assert.equal(
      (await fetch(`${srv.url}/api/terminals/${terminal.id}/input`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ data: 'echo wave3-term-ok\n' }),
      })).status,
      200,
    );
    await waitFor(async () => {
      const bufRes = (await (await fetch(`${srv.url}/api/terminals/${terminal.id}/buffer`)).json()) as { buffer: string };
      return bufRes.buffer.includes('wave3-term-ok');
    });
    assert.equal((await fetch(`${srv.url}/api/terminals/${terminal.id}`, { method: 'DELETE' })).status, 200);

    // 4. Background tasks lifecycle
    const bgCreateRes = await fetch(`${srv.url}/api/bg-tasks`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ command: 'echo wave3-bg-hello && sleep 5', label: 'sleeper' }),
    });
    assert.equal(bgCreateRes.status, 201);
    const { task } = (await bgCreateRes.json()) as { task: { id: string } };
    assert.ok(task.id);

    const bgList = (await (await fetch(`${srv.url}/api/bg-tasks`)).json()) as { tasks: Array<{ id: string }> };
    assert.ok(bgList.tasks.some(t => t.id === task.id));

    await waitFor(async () => {
      const outRes = (await (await fetch(`${srv.url}/api/bg-tasks/${task.id}/output?tailLines=20`)).json()) as { output: string };
      return outRes.output.includes('wave3-bg-hello');
    });

    const bgStopRes = await fetch(`${srv.url}/api/bg-tasks/${task.id}/stop`, { method: 'POST' });
    assert.equal(bgStopRes.status, 200);

    // 5. Automations CRUD + Run Now + Runs list
    const autoCreateRes = await fetch(`${srv.url}/api/automations`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        name: 'Daily Check',
        prompt: 'Check repo health',
        scheduleType: 'cron',
        cronExpression: '0 9 * * 1-5',
      }),
    });
    assert.equal(autoCreateRes.status, 201);
    const { automation } = (await autoCreateRes.json()) as { automation: { id: string; state: string } };
    assert.ok(automation.id);

    const autoList = (await (await fetch(`${srv.url}/api/automations`)).json()) as { automations: Array<{ id: string }> };
    assert.ok(autoList.automations.some(a => a.id === automation.id));

    const autoPatchRes = await fetch(`${srv.url}/api/automations/${automation.id}`, {
      method: 'PATCH',
      headers: jsonHeaders,
      body: JSON.stringify({ state: 'paused' }),
    });
    assert.equal(autoPatchRes.status, 200);
    assert.equal(((await autoPatchRes.json()) as { automation: { state: string } }).automation.state, 'paused');

    const autoRunRes = await fetch(`${srv.url}/api/automations/${automation.id}/run`, { method: 'POST' });
    assert.equal(autoRunRes.status, 200);

    const autoRunsRes = (await (await fetch(`${srv.url}/api/automations/runs?automationId=${automation.id}`)).json()) as {
      runs: Array<{ automationId: string }>;
    };
    assert.ok(autoRunsRes.runs.length >= 1);

    assert.equal((await fetch(`${srv.url}/api/automations/${automation.id}`, { method: 'DELETE' })).status, 200);

    // 6. Code Intel (LSP diagnostics & symbols)
    const diagRes = await fetch(`${srv.url}/api/lsp/diagnostics`);
    assert.equal(diagRes.status, 200);
    const symRes = (await (await fetch(`${srv.url}/api/lsp/symbols?q=computeScore`)).json()) as {
      symbols: Array<{ name: string }>;
    };
    assert.ok(symRes.symbols.some(s => s.name === 'computeScore'));

    // 7. Declarative Hooks
    const saveHooksRes = await fetch(`${srv.url}/api/hooks`, {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({
        hooks: {
          postEdit: [{ id: 'fmt', command: 'echo formatted', enabled: true }],
        },
      }),
    });
    assert.equal(saveHooksRes.status, 200);
    const getHooks = (await (await fetch(`${srv.url}/api/hooks`)).json()) as {
      hooks: { postEdit?: Array<{ id: string }> };
    };
    assert.equal(getHooks.hooks.postEdit?.[0]?.id, 'fmt');

    // 8. Conditional Rules
    const saveRuleRes = await fetch(`${srv.url}/api/rules`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        name: 'ts-style',
        content: '---\nglobs: ["**/*.ts"]\n---\nPrefer const over let.\n',
      }),
    });
    assert.equal(saveRuleRes.status, 201);
    const rulesList = (await (await fetch(`${srv.url}/api/rules`)).json()) as { rules: Array<{ name: string }> };
    assert.ok(rulesList.rules.some(r => r.name === 'ts-style'));
    assert.equal((await fetch(`${srv.url}/api/rules/ts-style`, { method: 'DELETE' })).status, 200);

    // 9. Scoped Skills & Skill Resource
    const scopedSkillsRes = await fetch(`${srv.url}/api/skills/scoped`);
    assert.equal(scopedSkillsRes.status, 200);
    const scopedSkills = (await scopedSkillsRes.json()) as { skills: Array<{ name: string; scope: string }> };
    assert.ok(scopedSkills.skills.some(s => s.name === 'demo-skill' && s.scope === 'workspace'));

    const skillResourceRes = await fetch(`${srv.url}/api/skills/demo-skill/resource?path=references/guide.md`);
    assert.equal(skillResourceRes.status, 200);
    const skillResource = (await skillResourceRes.json()) as { content: string };
    assert.match(skillResource.content, /Hello resource!/);

    // 10. Swarm Messages & Tasks
    const swarmPostRes = await fetch(`${srv.url}/api/swarm/messages`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ sender: 'coordinator', text: 'Wave 3 routes online', channel: 'default' }),
    });
    assert.equal(swarmPostRes.status, 201);
    const swarmMsgs = (await (await fetch(`${srv.url}/api/swarm/messages?since=0&channel=default`)).json()) as {
      messages: Array<{ text: string }>;
    };
    assert.ok(swarmMsgs.messages.some(m => m.text === 'Wave 3 routes online'));
    const swarmTasksRes = await fetch(`${srv.url}/api/swarm/tasks?channel=default`);
    assert.equal(swarmTasksRes.status, 200);

    // 11. Connectors Catalog, OAuth Start (PKCE verifier kept server-side), and stdio connector
    const catalogRes = (await (await fetch(`${srv.url}/api/connectors/catalog`)).json()) as {
      catalog: Array<{ id: string }>;
    };
    assert.ok(catalogRes.catalog.length > 0);

    const oauthConnRes = await fetch(`${srv.url}/api/connectors`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        name: 'oauth_demo',
        transport: 'http',
        url: 'https://example.invalid/mcp',
        enabled: false,
        oauth: {
          authorizationUrl: 'https://auth.example.invalid/authorize',
          tokenUrl: 'https://auth.example.invalid/token',
          clientId: 'client-123',
          redirectUri: 'http://127.0.0.1:4110/oauth/callback',
          scopes: ['read'],
        },
      }),
    });
    assert.equal(oauthConnRes.status, 201);

    const oauthStartRes = await fetch(`${srv.url}/api/connectors/oauth_demo/oauth/start`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ redirectUri: 'http://127.0.0.1:4110/oauth/callback' }),
    });
    assert.equal(oauthStartRes.status, 200);
    const oauthStart = (await oauthStartRes.json()) as Record<string, unknown>;
    assert.match(String(oauthStart.url ?? ''), /^https:\/\/auth\.example\.invalid\/authorize/);
    assert.ok(typeof oauthStart.state === 'string' && oauthStart.state.length > 0);
    assert.equal('codeVerifier' in oauthStart, false, 'PKCE codeVerifier must stay server-side');

    const stdioConnRes = await fetch(`${srv.url}/api/connectors`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        name: 'stdio_demo',
        transport: 'stdio',
        command: 'node',
        args: ['-e', 'process.exit(0)'],
        enabled: false,
      }),
    });
    assert.equal(stdioConnRes.status, 201);

    // 12. Secrets dotenv import (returns metadata only, never raw secret values)
    const importRes = await fetch(`${srv.url}/api/secrets/import`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        dotenv: 'STRIPE_KEY=sk_test_supersecret_999\nEMPTY_VAR=\n',
        scope: 'workspace',
      }),
    });
    assert.equal(importRes.status, 200);
    const importText = await importRes.text();
    assert.equal(importText.includes('sk_test_supersecret_999'), false, 'Secrets import must never echo plaintext values');
    const importData = JSON.parse(importText) as { imported: Array<{ name: string }> };
    assert.ok(importData.imported.some(s => s.name === 'STRIPE_KEY'));

    // 13. PUT /api/config accepts Wave 3 approval modes and engine knobs
    const cfgRes = await fetch(`${srv.url}/api/config`, {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({
        approvalMode: 'explore',
        tokenBudget: 50_000,
        allowNetwork: false,
        blockedBashPatterns: ['rm -rf /'],
      }),
    });
    assert.equal(cfgRes.status, 200);
    const cfgData = (await cfgRes.json()) as { defaultMode: string; engineKnobs?: { tokenBudget?: number } };
    assert.equal(cfgData.defaultMode, 'explore');
    assert.equal(cfgData.engineKnobs?.tokenBudget, 50_000);
  } finally {
    await srv.close();
    controller.close();
    await rm(root, { recursive: true, force: true });
  }
});
