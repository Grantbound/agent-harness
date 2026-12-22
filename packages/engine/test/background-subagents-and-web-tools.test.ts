import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createHarnessCup,
  extractHtmlContent,
  isBlockedIpAddress,
  isBlockedWebHostname,
  loadHarnessState,
  openGrantboundStore,
  parseDuckDuckGoHtmlResults,
  runAgentLoop,
  SessionLog,
  SUBAGENT_TOOL_PROFILES,
  validatePublicWebUrl,
  Workspace,
} from '../src/index.js';

const execFileAsync = promisify(execFile);

async function tmpWorkspace(): Promise<Workspace> {
  const root = join(tmpdir(), `harness-bg-web-${randomUUID()}`);
  await mkdir(join(root, '.harness'), { recursive: true });
  return new Workspace(root);
}

test('web SSRF protection blocks localhost, RFC1918, metadata, IPv6 private, DNS-private, and redirect-to-private URLs', async () => {
  assert.equal(isBlockedIpAddress('127.0.0.1'), true);
  assert.equal(isBlockedIpAddress('10.1.2.3'), true);
  assert.equal(isBlockedIpAddress('169.254.169.254'), true);
  assert.equal(isBlockedIpAddress('192.168.1.10'), true);
  assert.equal(isBlockedIpAddress('172.16.0.5'), true);
  assert.equal(isBlockedIpAddress('::1'), true);
  assert.equal(isBlockedIpAddress('fc00::1'), true);
  assert.equal(isBlockedIpAddress('::ffff:127.0.0.1'), true);
  assert.equal(isBlockedIpAddress('93.184.216.34'), false);

  assert.equal(isBlockedWebHostname('localhost'), true);
  assert.equal(isBlockedWebHostname('api.internal'), true);
  assert.equal(isBlockedWebHostname('metadata.google.internal'), true);
  assert.equal(isBlockedWebHostname('2130706433'), true);
  assert.equal(isBlockedWebHostname('example.com'), false);

  await assert.rejects(() => validatePublicWebUrl('file:///etc/passwd'), /WEB_INVALID_URL/);
  await assert.rejects(() => validatePublicWebUrl('http://127.0.0.1:8080/secret'), /WEB_SSRF_BLOCKED/);
  await assert.rejects(() => validatePublicWebUrl('http://169.254.169.254/latest/meta-data/'), /WEB_SSRF_BLOCKED/);
  await assert.rejects(
    () => validatePublicWebUrl('https://evil.example', async () => [{ address: '10.0.0.4', family: 4 }]),
    /WEB_SSRF_BLOCKED/,
  );

  const ok = await validatePublicWebUrl('https://example.com/docs', async () => [{ address: '93.184.216.34', family: 4 }]);
  assert.equal(ok.hostname, 'example.com');
});

test('web.fetch and web.search extract content, filter domains, and propagate untrusted_external provenance', async () => {
  const workspace = await tmpWorkspace();
  const { grantbound, coder, runtime } = createHarnessCup(workspace, { approvalMode: 'autonomous' });

  const sampleHtml = `
    <!doctype html>
    <html>
      <head><title>Grantbound Docs &amp; Guide</title><script>evil()</script></head>
      <body><h1>Overview</h1><p>Least-privilege <a href="https://example.com/spec">spec</a>.</p></body>
    </html>
  `;
  const ddgHtml = `
    <div class="result">
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fapi%2Ffs.html">Node FS Docs</a>
      <a class="result__snippet">File system module documentation &amp; examples.</a>
    </div>
    <div class="result">
      <a class="result__a" href="https://other.example.com/post">Other Post</a>
      <a class="result__snippet">Unrelated blog post.</a>
    </div>
  `;

  const extracted = extractHtmlContent(sampleHtml, 'markdown');
  assert.equal(extracted.title, 'Grantbound Docs & Guide');
  assert.match(extracted.content, /# Overview/);
  assert.match(extracted.content, /\[spec\]\(https:\/\/example\.com\/spec\)/);
  assert.doesNotMatch(extracted.content, /evil\(\)/);

  const parsedDdg = parseDuckDuckGoHtmlResults(ddgHtml, 5);
  assert.equal(parsedDdg.length, 2);
  assert.equal(parsedDdg[0]?.url, 'https://nodejs.org/api/fs.html');

  runtime.webOverrides = {
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: (async (url: string | URL) => {
      const u = String(url);
      if (u.includes('duckduckgo.com')) {
        return new Response(ddgHtml, { status: 200, headers: { 'content-type': 'text/html' } });
      }
      if (u.includes('redirect-private')) {
        return new Response('', { status: 302, headers: { location: 'http://127.0.0.1/admin' } });
      }
      return new Response(sampleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }) as typeof fetch,
  };

  // Redirect to private IP must fail closed
  const ssrfRedirect = await grantbound.executeWithResult({
    subject: coder,
    capability: 'web.fetch',
    input: { url: 'https://example.com/redirect-private' },
    purpose: 'coding',
    context: { purpose: 'coding', channel: 'cli' },
  });
  assert.equal(ssrfRedirect.receipt.status, 'failed');

  // Public fetch succeeds
  const fetched = await grantbound.executeWithResult({
    subject: coder,
    capability: 'web.fetch',
    input: { url: 'https://example.com/docs', format: 'markdown' },
    purpose: 'coding',
    context: { purpose: 'coding', channel: 'cli' },
  });
  assert.equal(fetched.receipt.status, 'succeeded');
  assert.equal((fetched.result as { title?: string }).title, 'Grantbound Docs & Guide');

  // Domain-filtered web.search succeeds
  const searched = await grantbound.executeWithResult({
    subject: coder,
    capability: 'web.search',
    input: { query: 'node fs', domains: ['nodejs.org'] },
    purpose: 'coding',
    context: { purpose: 'coding', channel: 'cli' },
  });
  assert.equal(searched.receipt.status, 'succeeded');
  const results = (searched.result as { results: Array<{ url: string }> }).results;
  assert.equal(results.length, 1);
  assert.equal(results[0]?.url, 'https://nodejs.org/api/fs.html');

  // web.fetch & web.search carry untrusted_external provenance tags
  assert.deepEqual(grantbound.getResource('web.fetch')?.provenanceTags, ['untrusted_external']);
  assert.deepEqual(grantbound.getResource('web.search')?.provenanceTags, ['untrusted_external']);
});

test('fine-scoped read-only workspace.list and workspace.git_* tools work without shell access', async () => {
  const workspace = await tmpWorkspace();
  await workspace.writeText('src/hello.ts', 'export const x = 1;\n');
  await execFileAsync('git', ['init'], { cwd: workspace.root });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: workspace.root });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: workspace.root });
  await execFileAsync('git', ['add', 'src/hello.ts'], { cwd: workspace.root });
  await execFileAsync('git', ['commit', '-m', 'init hello'], { cwd: workspace.root });
  await workspace.writeText('src/hello.ts', 'export const x = 2;\n');

  const { grantbound, coder } = createHarnessCup(workspace, { approvalMode: 'autonomous' });

  const listed = await grantbound.executeWithResult({
    subject: coder,
    capability: 'workspace.list',
    input: { maxDepth: 2 },
    purpose: 'coding',
    context: { purpose: 'coding', channel: 'cli' },
  });
  assert.equal(listed.receipt.status, 'succeeded');
  const paths = (listed.result as { entries: Array<{ path: string }> }).entries.map(e => e.path);
  assert.ok(paths.includes('src/hello.ts'));
  assert.ok(!paths.some(p => p.startsWith('.harness')));

  const status = await grantbound.executeWithResult({
    subject: coder,
    capability: 'workspace.git_status',
    input: {},
    purpose: 'coding',
    context: { purpose: 'coding', channel: 'cli' },
  });
  assert.equal(status.receipt.status, 'succeeded');
  assert.equal((status.result as { clean: boolean }).clean, false);

  const diff = await grantbound.executeWithResult({
    subject: coder,
    capability: 'workspace.git_diff',
    input: { path: 'src/hello.ts' },
    purpose: 'coding',
    context: { purpose: 'coding', channel: 'cli' },
  });
  assert.equal(diff.receipt.status, 'succeeded');
  assert.match((diff.result as { diff: string }).diff, /export const x = 2/);

  // Flag injection in git ref must fail closed
  const badRef = await grantbound.executeWithResult({
    subject: coder,
    capability: 'workspace.git_diff',
    input: { base: '--output=/tmp/pwn' },
    purpose: 'coding',
    context: { purpose: 'coding', channel: 'cli' },
  });
  assert.equal(badRef.receipt.status, 'failed');

  const log = await grantbound.executeWithResult({
    subject: coder,
    capability: 'workspace.git_log',
    input: { limit: 5 },
    purpose: 'coding',
    context: { purpose: 'coding', channel: 'cli' },
  });
  assert.equal(log.receipt.status, 'succeeded');
  assert.equal((log.result as { commits: Array<{ subject: string }> }).commits[0]?.subject, 'init hello');
});

test('background subagent with research profile survives parent abort, uses web.fetch without bash, and propagates provenance via status', async () => {
  const workspace = await tmpWorkspace();
  const store = openGrantboundStore(workspace);
  try {
    const { grantbound, coder, runtime } = createHarnessCup(workspace, { store, approvalMode: 'autonomous' });
    runtime.webOverrides = {
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: (async () => new Response('<html><title>Ref</title><body>API v2 details</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })) as typeof fetch,
    };

    let releaseSubagent!: () => void;
    const subagentGate = new Promise<void>(resolve => {
      releaseSubagent = resolve;
    });
    let subagentToolsSeen: string[] = [];
    let childTurn = 0;

    runtime.model = {
      async complete(_messages, tools, signal) {
        if (tools.some(t => t.name === 'harness.subagent.run')) {
          return { text: 'Parent ready', toolCalls: [] };
        }
        subagentToolsSeen = tools.map(t => t.name);
        childTurn += 1;
        if (childTurn === 1) {
          await subagentGate;
          if (signal?.aborted) throw new Error('CHILD_ABORTED');
          return {
            text: '',
            toolCalls: [{
              id: 'wf1',
              name: 'web.fetch',
              arguments: JSON.stringify({ url: 'https://example.com/api' }),
            }],
          };
        }
        return { text: 'Found API v2 details from example.com', toolCalls: [] };
      },
    };

    // Launch background subagent using fine-scoped `research` profile (has web.fetch/web.search, NO bash/exec)
    const parentAbort = new AbortController();
    const launch = await grantbound.executeWithResult({
      subject: coder,
      capability: 'harness.subagent.run',
      input: {
        name: 'web-researcher',
        goal: 'Fetch API v2 docs',
        prompt: 'You research web documentation.',
        profile: 'research',
        background: true,
      },
      purpose: 'coding',
      signal: parentAbort.signal,
      context: { purpose: 'coding', channel: 'gui', sessionId: 'sess-bg-1' },
    });
    assert.equal(launch.receipt.status, 'succeeded');
    const launchRes = launch.result as { runId: string; status: string; background: boolean; allow: string[] };
    assert.equal(launchRes.status, 'running');
    assert.equal(launchRes.background, true);
    assert.deepEqual(launchRes.allow, [...SUBAGENT_TOOL_PROFILES.research]);
    assert.ok(launchRes.allow.includes('web.fetch'));
    assert.ok(launchRes.allow.includes('web.search'));
    assert.ok(!launchRes.allow.includes('workspace.bash'));
    assert.ok(!launchRes.allow.includes('workspace.exec'));

    // Aborting the parent signal MUST NOT interrupt the background subagent
    parentAbort.abort();

    // Waiting with an aborted wait signal returns immediately WITHOUT killing the subagent
    const waitAbort = new AbortController();
    waitAbort.abort();
    const abortedWait = await grantbound.executeWithResult({
      subject: coder,
      capability: 'harness.subagent.status',
      input: { runId: launchRes.runId, wait: true, timeoutMs: 5000 },
      purpose: 'coding',
      signal: waitAbort.signal,
      context: { purpose: 'coding', channel: 'gui', sessionId: 'sess-bg-1' },
    });
    assert.equal(abortedWait.receipt.status, 'succeeded');
    assert.equal((abortedWait.result as { status: string }).status, 'running');

    // Now let the subagent complete
    releaseSubagent();

    // Parent checks status inside runAgentLoop so provenance propagation is verified end-to-end
    let parentCheckTurn = 0;
    const parentModel = {
      async complete(_messages: unknown, _tools: unknown) {
        parentCheckTurn += 1;
        if (parentCheckTurn === 1) {
          return {
            text: '',
            toolCalls: [{
              id: 'chk1',
              name: 'harness.subagent.status',
              arguments: JSON.stringify({ runId: launchRes.runId, wait: true, timeoutMs: 5000 }),
            }],
          };
        }
        return { text: 'Checked background subagent results.', toolCalls: [] };
      },
    };
    const state = await loadHarnessState(workspace, store, coder.id);
    const session = new SessionLog(workspace, 'sess-bg-1', store, coder.id);
    const loopRes = await runAgentLoop({
      grantbound,
      coder,
      workspace,
      state,
      model: parentModel,
      goal: 'Check researcher results',
      maxTurns: 4,
      session,
    });

    assert.equal(loopRes.stopReason, 'model_halt');
    assert.ok(subagentToolsSeen.includes('web.fetch'));
    assert.ok(!subagentToolsSeen.includes('workspace.bash'));
    assert.ok(
      loopRes.provenance?.includes('untrusted_external'),
      `Expected untrusted_external provenance propagated from background subagent via harness.subagent.status, got ${JSON.stringify(loopRes.provenance)}`,
    );

    const finalJob = runtime.subagentJobs?.get(launchRes.runId);
    assert.equal(finalJob?.status, 'completed');
    assert.match(finalJob?.text ?? '', /Found API v2 details/);
  } finally {
    store.close();
  }
});

test('harness.subagent.cancel explicitly stops a running background subagent', async () => {
  const workspace = await tmpWorkspace();
  const { grantbound, coder, runtime } = createHarnessCup(workspace, { approvalMode: 'autonomous' });

  runtime.model = {
    async complete(_messages, _tools, signal) {
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error('ABORTED'));
          return;
        }
        signal?.addEventListener('abort', () => reject(new Error('ABORTED')), { once: true });
      });
      return { text: 'never', toolCalls: [] };
    },
  };

  const launch = await grantbound.executeWithResult({
    subject: coder,
    capability: 'harness.subagent.run',
    input: {
      name: 'long-worker',
      goal: 'Wait forever',
      prompt: 'Wait.',
      profile: 'readonly',
      background: true,
    },
    purpose: 'coding',
    context: { purpose: 'coding', channel: 'gui', sessionId: 'sess-cancel-1' },
  });
  const runId = (launch.result as { runId: string }).runId;
  assert.equal(runtime.subagentJobs?.get(runId)?.status, 'running');

  const cancel = await grantbound.executeWithResult({
    subject: coder,
    capability: 'harness.subagent.cancel',
    input: { runId },
    purpose: 'coding',
    context: { purpose: 'coding', channel: 'gui', sessionId: 'sess-cancel-1' },
  });
  assert.equal((cancel.result as { cancelled: boolean }).cancelled, true);

  const waited = await runtime.subagentJobs?.waitFor(runId, { timeoutMs: 3000 });
  assert.equal(waited?.run.status, 'cancelled');
});
