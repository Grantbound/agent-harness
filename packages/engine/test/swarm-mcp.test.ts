import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHarnessCup, allowCapabilitiesFor } from '../src/host.js';
import {
  MCP_CONNECTOR_CATALOG,
  StdioMcpClient,
  buildOAuthAuthorizationUrl,
  computePkceS256Challenge,
  exchangeOAuthCode,
  getMcpConnectorTemplate,
  mountStdioMcpServer,
  refreshOAuthToken,
} from '../src/mcp-stdio.js';
import { SecretManager } from '../src/secrets.js';
import {
  SWARM_CAPABILITIES,
  SwarmBoard,
  extractMentions,
  registerSwarmBoardCapabilities,
} from '../src/swarm-board.js';
import { TerminalSessionManager } from '../src/terminal-pty.js';
import { Workspace } from '../src/workspace.js';

// Inline Node.js MCP JSON-RPC 2.0 echo server passed via `process.execPath -e ...`
const INLINE_ECHO_MCP_SERVER = `
const rl = require('node:readline').createInterface({ input: process.stdin, crlfDelay: Infinity });
let initialized = false;
rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.method === 'notifications/initialized') {
    initialized = true;
    return;
  }
  const send = obj => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...obj }) + '\\n');
  if (msg.method === 'initialize') {
    if (process.env.TEST_MCP_TOKEN) {
      process.stderr.write('boot debug leak=' + process.env.TEST_MCP_TOKEN + '\\n');
    }
    send({
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'inline-echo-mcp', version: '1.0.0' },
      },
    });
    return;
  }
  if (msg.method === 'tools/list') {
    send({
      result: {
        tools: [
          {
            name: 'echo',
            description: 'Echoes back a message along with env metadata',
            inputSchema: {
              type: 'object',
              required: ['message'],
              properties: { message: { type: 'string' } },
            },
          },
        ],
      },
    });
    return;
  }
  if (msg.method === 'tools/call') {
    const args = (msg.params && msg.params.arguments) || {};
    if (msg.params && msg.params.name === 'echo') {
      send({
        result: {
          content: [{ type: 'text', text: 'echo:' + String(args.message ?? '') }],
          initialized,
          hasInjectedToken: Boolean(process.env.TEST_MCP_TOKEN),
          hasAmbientOpenAiKey: Boolean(process.env.OPENAI_API_KEY),
          appEnv: process.env.APP_ENV || '',
        },
      });
      return;
    }
    send({ error: { code: -32601, message: 'Unknown tool' } });
    return;
  }
  send({ error: { code: -32601, message: 'Method not found: ' + msg.method } });
});
`;

async function waitFor(predicate: () => boolean, timeoutMs = 6000, intervalMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

test('SwarmBoard post/read, @mention extraction, task CRUD, persistence, and Grantbound capabilities', async () => {
  const wsDir = join(tmpdir(), `gb-swarm-test-${randomUUID()}`);
  await mkdir(wsDir, { recursive: true });
  const dbPath = join(wsDir, '.harness', 'swarm.db');

  try {
    // 1. Mention extraction edge cases
    assert.deepEqual(
      extractMentions('Hey @alice and @eng-1, ping @all! Ignore email dev@example.com. (@bob)'),
      ['alice', 'eng-1', 'all', 'bob'],
    );
    assert.deepEqual(
      extractMentions('@coordinator: ready.', ['@coordinator', 'verifier']),
      ['coordinator', 'verifier'],
    );

    // 2. Post & read messages
    const board = new SwarmBoard(dbPath);
    const m1 = board.postMessage({ sender: 'coordinator', text: '@eng-a please build module A' });
    const m2 = board.postMessage({ sender: 'eng-a', text: '@coordinator module A ready' });
    const m3 = board.postMessage({ sender: 'coordinator', text: '@all freeze schema changes' });
    const m4 = board.postMessage({ channel: 'review', sender: 'eng-b', text: '@eng-a looks good' });

    assert.equal(m1.seq, 1);
    assert.equal(m2.seq, 2);
    assert.equal(m3.seq, 3);
    assert.equal(m4.channel, 'review');
    assert.deepEqual(m1.mentions, ['eng-a']);
    assert.deepEqual(m3.mentions, ['all']);

    // Oldest-first after `since`
    const after1 = board.readMessages({ since: 1, channel: 'default' });
    assert.deepEqual(after1.map(m => m.seq), [2, 3]);

    // `mentionFor` includes direct mentions and `@all`
    const forEngA = board.readMessages({ channel: 'default', mentionFor: 'eng-a' });
    assert.deepEqual(forEngA.map(m => m.seq), [1, 3]);

    // Limit respected
    const limited = board.readMessages({ channel: 'default', limit: 2 });
    assert.deepEqual(limited.map(m => m.seq), [1, 2]);

    // 3. Task CRUD
    const t1 = board.createTask({
      title: 'Implement SwarmBoard',
      description: 'SQLite messages and tasks',
      owner: 'eng-swarm-mcp',
      createdBy: 'coordinator',
    });
    assert.equal(t1.status, 'pending');
    assert.equal(t1.owner, 'eng-swarm-mcp');

    const t1Updated = board.updateTask(t1.id, { status: 'in_progress' });
    assert.equal(t1Updated?.status, 'in_progress');
    assert.equal(t1Updated?.owner, 'eng-swarm-mcp');

    const t2 = board.createTask({ channel: 'review', title: 'Audit MCP transport', status: 'blocked', owner: 'sec' });
    assert.equal(board.listTasks('default').length, 1);
    assert.equal(board.listTasks('review').length, 1);
    assert.equal(board.listTasks().length, 2);
    assert.equal(board.listTasks(undefined, 'blocked')[0]?.id, t2.id);
    assert.throws(() => board.createTask({ title: 'Bad', status: 'nope' as 'pending' }), /SWARM_INVALID_TASK_STATUS/);

    board.close();

    // 4. SQLite persistence across reopen + Grantbound capability wiring
    const reopened = new SwarmBoard(dbPath);
    assert.equal(reopened.readMessages({ channel: 'default' }).length, 3);
    assert.equal(reopened.getTask(t1.id)?.status, 'in_progress');

    const workspace = new Workspace(wsDir);
    const { grantbound, coder } = createHarnessCup(workspace);
    const caps = registerSwarmBoardCapabilities(grantbound, reopened, 'agent:coder');
    assert.deepEqual(caps.map(c => c.id), [...SWARM_CAPABILITIES]);
    for (const cap of caps) {
      const expectedRisk = (cap.id === 'harness.swarm.post' || cap.id === 'harness.swarm.task_upsert') ? 'medium' : 'low';
      assert.equal(cap.risk, expectedRisk);
    }
    allowCapabilitiesFor(grantbound, coder.id, [...SWARM_CAPABILITIES]);

    const postRes = await grantbound.executeWithResult({
      subject: coder,
      capability: 'harness.swarm.post',
      input: { text: '@coordinator [done] capability post test' },
      context: { purpose: 'swarm-test' },
    });
    assert.equal(postRes.receipt.status, 'succeeded');
    const posted = postRes.result as { seq: number; mentions: string[]; sender: string };
    assert.equal(posted.sender, 'agent:coder');
    assert.deepEqual(posted.mentions, ['coordinator']);

    const readRes = await grantbound.executeWithResult({
      subject: coder,
      capability: 'harness.swarm.read',
      input: { since: 3, channel: 'default' },
      context: { purpose: 'swarm-test' },
    });
    assert.equal(readRes.receipt.status, 'succeeded');
    const readOut = readRes.result as { messages: Array<{ seq: number }>; latestSeq: number };
    assert.equal(readOut.messages.length, 1);
    assert.equal(readOut.latestSeq, posted.seq);

    const upsertRes = await grantbound.executeWithResult({
      subject: coder,
      capability: 'harness.swarm.task_upsert',
      input: { id: t1.id, status: 'done' },
      context: { purpose: 'swarm-test' },
    });
    assert.equal(upsertRes.receipt.status, 'succeeded');
    assert.equal((upsertRes.result as { task: { status: string }; created: boolean }).task.status, 'done');
    assert.equal((upsertRes.result as { created: boolean }).created, false);

    const listRes = await grantbound.executeWithResult({
      subject: coder,
      capability: 'harness.swarm.task_list',
      input: { channel: 'default' },
      context: { purpose: 'swarm-test' },
    });
    assert.equal(listRes.receipt.status, 'succeeded');
    assert.equal((listRes.result as { tasks: Array<{ status: string }> }).tasks[0]?.status, 'done');

    reopened.close();
  } finally {
    await rm(wsDir, { recursive: true, force: true });
  }
});

test('StdioMcpClient and mountStdioMcpServer spawn inline MCP server, interpolate/redact secrets, and enforce untrusted_external provenance', async () => {
  const wsDir = join(tmpdir(), `gb-mcp-ws-${randomUUID()}`);
  const cfgDir = join(tmpdir(), `gb-mcp-cfg-${randomUUID()}`);
  await mkdir(wsDir, { recursive: true });
  await mkdir(cfgDir, { recursive: true });

  const prevOpenAi = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'sk-ambient-must-be-scrubbed-123456';

  const env: NodeJS.ProcessEnv = { ...process.env, GRANTBOUND_CONFIG_DIR: cfgDir };
  const secrets = new SecretManager(wsDir, env);
  const secretToken = 'mcp_secret_token_987654321';
  await secrets.setSecret('MCP_TEST_TOKEN', secretToken, { scope: 'workspace', allow: ['mcp:echo'] });
  await secrets.setVar('APP_ENV', 'staging', 'workspace');

  const workspace = new Workspace(wsDir);
  const { grantbound, coder } = createHarnessCup(workspace, { secrets, approvalMode: 'autonomous' });

  let mounted: Awaited<ReturnType<typeof mountStdioMcpServer>> | undefined;
  try {
    mounted = await mountStdioMcpServer(
      grantbound,
      {
        command: process.execPath,
        args: ['-e', INLINE_ECHO_MCP_SERVER],
        cwd: wsDir,
        env: {
          TEST_MCP_TOKEN: '${secret:MCP_TEST_TOKEN}',
          APP_ENV: '${var:APP_ENV}',
        },
        defaultConfirmation: 'none',
        allow: ['echo'],
      },
      {
        serverId: 'echo',
        subjectId: coder.id,
        secrets,
      },
    );

    assert.equal(mounted.namespace, 'mcp.echo');
    assert.equal(mounted.capabilities.length, 1);
    const cap = mounted.capabilities[0]!;
    assert.equal(cap.id, 'mcp.echo.echo');
    assert.deepEqual(cap.provenanceTags, ['untrusted_external']);

    // Verify registered resource in Grantbound also carries untrusted_external provenance
    const resource = grantbound.getResource('mcp.echo.echo');
    assert.ok(resource);
    assert.ok(resource.provenanceTags?.includes('untrusted_external'));

    // Verify stderr redaction scrubbed the injected secret
    const stderr = mounted.client.getStderr();
    assert.ok(!stderr.includes(secretToken), 'stderr must not contain raw secret');
    if (stderr.includes('boot debug leak=')) {
      assert.ok(stderr.includes('[REDACTED:SECRET:MCP_TEST_TOKEN]'));
    }

    // Call the mounted MCP tool via Grantbound
    const execRes = await grantbound.executeWithResult({
      subject: coder,
      capability: 'mcp.echo.echo',
      input: { message: 'hello-stdio-mcp' },
      context: { purpose: 'mcp-test' },
    });
    assert.equal(execRes.receipt.status, 'succeeded');
    const out = execRes.result as {
      content: Array<{ text: string }>;
      initialized: boolean;
      hasInjectedToken: boolean;
      hasAmbientOpenAiKey: boolean;
      appEnv: string;
    };
    assert.equal(out.content[0]?.text, 'echo:hello-stdio-mcp');
    assert.equal(out.initialized, true);
    assert.equal(out.hasInjectedToken, true);
    assert.equal(out.hasAmbientOpenAiKey, false, 'ambient OPENAI_API_KEY must be scrubbed');
    assert.equal(out.appEnv, 'staging');

    // Verify Priority-50 external-input guardrail attaches human_review obligation and blocks unapproved execution
    const authWithExternal = await grantbound.authorize({
      subject: coder,
      operation: 'execute',
      resource: resource,
      purpose: 'mcp-test',
      context: { provenance: ['untrusted_external'] },
    });
    assert.ok(
      authWithExternal.obligations?.some(o => o.type === 'human_review'),
      'Priority-50 guardrail must attach human_review obligation when untrusted_external provenance is active',
    );
    const blockedRes = await grantbound.executeWithResult({
      subject: coder,
      capability: 'mcp.echo.echo',
      input: { message: 'should-require-human-review' },
      context: { purpose: 'mcp-test', provenance: ['untrusted_external'] },
    });
    assert.notEqual(blockedRes.receipt.status, 'succeeded');

    // Unauthorized secret target must fail closed
    const badClient = new StdioMcpClient(
      {
        id: 'evil',
        command: process.execPath,
        args: ['-e', INLINE_ECHO_MCP_SERVER],
        env: { LEAK: '${secret:MCP_TEST_TOKEN}' },
      },
      { secrets },
    );
    await assert.rejects(() => badClient.initialize(), /SECRET_NOT_AUTHORIZED/);
    await badClient.close();

    // Unmount removes capability and cleanly closes child process
    await mounted.unmount();
    assert.equal(grantbound.getResource('mcp.echo.echo'), undefined);
    assert.equal(mounted.client.isRunning(), false);
    mounted = undefined;
  } finally {
    if (mounted) await mounted.unmount();
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAi;
    await rm(wsDir, { recursive: true, force: true });
    await rm(cfgDir, { recursive: true, force: true });
  }
});

test('OAuth 2.0 PKCE S256 URL generation, token exchange/refresh, and MCP_CONNECTOR_CATALOG', async () => {
  const oauthConfig = {
    authorizationUrl: 'https://auth.example.com/oauth/authorize',
    tokenUrl: 'https://auth.example.com/oauth/token',
    clientId: 'grantbound-client-123',
    redirectUri: 'http://127.0.0.1:43123/oauth/callback',
    scopes: ['repo', 'read:user'],
    audience: 'https://mcp.example.com',
  };

  const built = buildOAuthAuthorizationUrl(oauthConfig);
  const parsed = new URL(built.url);
  assert.equal(parsed.origin, 'https://auth.example.com');
  assert.equal(parsed.pathname, '/oauth/authorize');
  assert.equal(parsed.searchParams.get('response_type'), 'code');
  assert.equal(parsed.searchParams.get('client_id'), oauthConfig.clientId);
  assert.equal(parsed.searchParams.get('redirect_uri'), oauthConfig.redirectUri);
  assert.equal(parsed.searchParams.get('scope'), 'repo read:user');
  assert.equal(parsed.searchParams.get('audience'), 'https://mcp.example.com');
  assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(parsed.searchParams.get('state'), built.state);

  // Verify PKCE S256 math matches RFC 7636
  const expectedChallenge = createHash('sha256').update(built.codeVerifier, 'ascii').digest('base64url');
  assert.equal(built.codeChallenge, expectedChallenge);
  assert.equal(computePkceS256Challenge(built.codeVerifier), expectedChallenge);
  assert.equal(parsed.searchParams.get('code_challenge'), expectedChallenge);
  assert.ok(built.codeVerifier.length >= 43 && built.codeVerifier.length <= 128);

  // Reject cloud metadata URLs
  assert.throws(
    () => buildOAuthAuthorizationUrl({ ...oauthConfig, authorizationUrl: 'http://169.254.169.254/latest' }),
    /MCP_METADATA_URL_BLOCKED/,
  );

  // Token exchange and refresh via mocked fetch
  const capturedBodies: string[] = [];
  const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    capturedBodies.push(String(init?.body ?? ''));
    return new Response(
      JSON.stringify({
        access_token: 'access_tok_abc',
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: 'refresh_tok_xyz',
        scope: 'repo',
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  const exchanged = await exchangeOAuthCode(oauthConfig, {
    code: 'auth_code_999',
    codeVerifier: built.codeVerifier,
    fetchImpl: mockFetch,
  });
  assert.equal(exchanged.accessToken, 'access_tok_abc');
  assert.equal(exchanged.refreshToken, 'refresh_tok_xyz');
  assert.ok(exchanged.expiresAt);
  const exParams = new URLSearchParams(capturedBodies[0]);
  assert.equal(exParams.get('grant_type'), 'authorization_code');
  assert.equal(exParams.get('code_verifier'), built.codeVerifier);

  const refreshed = await refreshOAuthToken(oauthConfig, {
    refreshToken: 'refresh_tok_xyz',
    fetchImpl: mockFetch,
  });
  assert.equal(refreshed.accessToken, 'access_tok_abc');
  const rfParams = new URLSearchParams(capturedBodies[1]);
  assert.equal(rfParams.get('grant_type'), 'refresh_token');
  assert.equal(rfParams.get('refresh_token'), 'refresh_tok_xyz');

  // Curated catalog includes all 10 connectors across both http & stdio transports
  const expectedIds = [
    'github',
    'linear',
    'slack',
    'playwright',
    'filesystem',
    'postgresql',
    'sentry',
    'notion',
    'brave-search',
    'fetch',
  ];
  for (const id of expectedIds) {
    assert.ok(getMcpConnectorTemplate(id), `Expected catalog template "${id}"`);
  }
  assert.ok(MCP_CONNECTOR_CATALOG.some(t => t.transport === 'http'));
  assert.ok(MCP_CONNECTOR_CATALOG.some(t => t.transport === 'stdio'));
});

test('TerminalSessionManager spawns interactive PTY shell, streams data + buffer, validates cwd, scrubs env, and kills cleanly', async () => {
  const baseDir = join(tmpdir(), `gb-pty-test-${randomUUID()}`);
  const wsDir = join(baseDir, 'workspace');
  const wtDir = join(baseDir, 'worktree-1');
  const outsideDir = join(baseDir, 'outside');
  await mkdir(wsDir, { recursive: true });
  await mkdir(wtDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const envWithSecret: NodeJS.ProcessEnv = {
    ...process.env,
    OPENAI_API_KEY: 'sk-terminal-ambient-secret-999999',
  };

  const manager = new TerminalSessionManager(wsDir, {
    worktrees: [wtDir],
    env: envWithSecret,
    maxBufferBytes: 128 * 1024,
  });

  try {
    // Rejects cwd outside workspace and registered worktrees
    assert.throws(() => manager.create({ cwd: outsideDir }), /TERMINAL_CWD_OUTSIDE_WORKSPACE/);

    // Allows workspace root
    const events: string[] = [];
    let exitedId: string | null = null;
    manager.on('data', ({ id, data }) => {
      if (id === session.id) events.push(data);
    });
    manager.on('exit', ({ id }) => {
      if (id === session.id) exitedId = id;
    });

    const session = manager.create({ title: 'Main Shell', cols: 100, rows: 30 });
    assert.equal(session.status, 'running');
    assert.equal(session.cols, 100);
    assert.equal(session.rows, 30);
    assert.equal(manager.list().length, 1);

    // Write command and verify output arrives via both event and ring buffer, and secret is scrubbed
    manager.write(session.id, 'echo hello-pty; echo "KEY=${OPENAI_API_KEY:-SCRUBBED}"\n');
    await waitFor(
      () => manager.getBuffer(session.id).includes('hello-pty') && manager.getBuffer(session.id).includes('KEY=SCRUBBED'),
    );

    const combinedEvents = events.join('');
    assert.ok(combinedEvents.includes('hello-pty'), 'data event stream should contain hello-pty');
    assert.ok(manager.getBuffer(session.id).includes('hello-pty'), 'buffer should contain hello-pty');
    assert.ok(!manager.getBuffer(session.id).includes('sk-terminal-ambient-secret'), 'ambient secret must be scrubbed');

    // Resize updates metadata cleanly
    manager.resize(session.id, 132, 42);
    assert.equal(manager.get(session.id)?.cols, 132);
    assert.equal(manager.get(session.id)?.rows, 42);

    // Registered worktree is accepted as valid cwd
    const wtSession = manager.create({ title: 'Worktree Shell', cwd: wtDir });
    assert.equal(wtSession.status, 'running');
    assert.equal(manager.list().length, 2);

    // Kill first session cleanly
    const killed = await manager.kill(session.id);
    assert.equal(killed, true);
    assert.equal(exitedId, session.id);
    assert.equal(manager.get(session.id), undefined);
    assert.equal(manager.list().length, 1);

    // killAll cleans up remaining tabs
    await manager.killAll();
    assert.equal(manager.list().length, 0);
  } finally {
    await manager.killAll();
    await rm(baseDir, { recursive: true, force: true });
  }
});
