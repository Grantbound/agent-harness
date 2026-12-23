import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { AnthropicModel } from '../src/anthropic-provider.js';
import { validateCliModelName } from '../src/cli-provider.js';
import { compactMessages, estimateTokens } from '../src/compaction.js';
import { globWorkspace, grepWorkspace } from '../src/fs-tools.js';
import { openGrantboundStore } from '../src/grantbound-store.js';
import { ensureHarnessLayout, loadHarnessState } from '../src/harness-state.js';
import { createDefaultHooks } from '../src/hooks.js';
import { applySessionApprovalMode, createHarnessCup } from '../src/host.js';
import { runAgentLoop } from '../src/loop.js';
import { createHttpMcpClient, validateMcpServerUrl } from '../src/mcp-loader.js';
import { createModel, resolveModelConfig, type LanguageModel } from '../src/provider.js';
import { buildBwrapArgs, buildSeatbeltProfile } from '../src/sandbox.js';
import { SessionLog } from '../src/session.js';
import { transcribeAudio } from '../src/voice.js';
import { listVoiceModels } from '../src/voice-installer.js';
import { Workspace } from '../src/workspace.js';

let suiteCfgDir = '';
let suitePrevCfgDir: string | undefined;

before(async () => {
  suiteCfgDir = join(tmpdir(), `harness-eng-audit-cfg-${randomUUID()}`);
  await mkdir(suiteCfgDir, { recursive: true });
  suitePrevCfgDir = process.env.GRANTBOUND_CONFIG_DIR;
  process.env.GRANTBOUND_CONFIG_DIR = suiteCfgDir;
});

after(async () => {
  if (suitePrevCfgDir === undefined) delete process.env.GRANTBOUND_CONFIG_DIR;
  else process.env.GRANTBOUND_CONFIG_DIR = suitePrevCfgDir;
  if (suiteCfgDir) await rm(suiteCfgDir, { recursive: true, force: true });
});

test('workspace turbo mode does not override per-chat ask mode', async () => {
  const root = join(tmpdir(), `harness-turbo-prio-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  const ws = new Workspace(root);
  const store = openGrantboundStore(ws);
  const { grantbound, coder } = createHarnessCup(ws, { store, approvalMode: 'turbo' });
  try {
    await store.ready;
    applySessionApprovalMode(grantbound, 'sess-ask', 'ask', coder.id);
    const askPrepared = await grantbound.prepare({
      subject: coder,
      capability: 'workspace.write',
      input: { path: 'a.txt', content: 'hi' },
      context: { sessionId: 'sess-ask', workspace: root },
    });
    assert.equal(askPrepared.requiresConfirmation, true);

    const turboPrepared = await grantbound.prepare({
      subject: coder,
      capability: 'workspace.write',
      input: { path: 'a.txt', content: 'hi' },
      context: { sessionId: 'sess-default', workspace: root },
    });
    assert.equal(turboPrepared.requiresConfirmation, false);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('buildBwrapArgs masks regular sensitive files with --ro-bind /dev/null rather than --tmpfs', async () => {
  const root = join(tmpdir(), `harness-bwrap-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  try {
    const args = buildBwrapArgs(root, '/bin/sh', ['-c', 'echo hi'], false);
    const gitCreds = join(homedir(), '.git-credentials');
    const netrc = join(homedir(), '.netrc');
    for (const filePath of [gitCreds, netrc]) {
      for (let i = 0; i < args.length; i++) {
        if (args[i] === filePath) {
          assert.notEqual(args[i - 1], '--tmpfs', `${filePath} must not be masked with --tmpfs`);
        }
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('workspace tools reject case-variant .HARNESS paths and resolveModelConfig honors explicit empty baseUrl', async () => {
  const root = join(tmpdir(), `harness-case-${randomUUID()}`);
  await mkdir(join(root, '.harness'), { recursive: true });
  await writeFile(join(root, '.harness', 'secret.txt'), 'top-secret', 'utf8');
  const ws = new Workspace(root);
  const store = openGrantboundStore(ws);
  const { grantbound, coder } = createHarnessCup(ws, { store, approvalMode: 'autonomous' });
  try {
    await store.ready;
    const receipt = await grantbound.execute({
      subject: coder,
      capability: 'workspace.read',
      input: { path: '.HARNESS/secret.txt' },
      context: { workspace: root },
    });
    assert.notEqual(receipt.status, 'succeeded');
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }

  const prevBase = process.env.OPENAI_BASE_URL;
  const prevKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_BASE_URL = 'https://proxy.example/v1';
  process.env.OPENAI_API_KEY = 'sk-test';
  try {
    const cfg = resolveModelConfig({ baseUrl: '' });
    assert.equal(cfg?.baseUrl, 'https://api.openai.com/v1');
  } finally {
    if (prevBase === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = prevBase;
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevKey;
  }
});

test('OpenAiCompatibleModel separates parallel SSE tool calls even when tc.index is reused with distinct ids', async () => {
  const model = createModel({ apiKey: 'k', baseUrl: 'https://example.test/v1', model: 'm' });
  const originalFetch = globalThis.fetch;
  const sseChunks = [
    `data: ${JSON.stringify({
      choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'workspace_read', arguments: '{"path":"a.ts"}' } }] } }],
    })}\n\n`,
    `data: ${JSON.stringify({
      choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_2', function: { name: 'workspace_read', arguments: '{"path":"b.ts"}' } }] } }],
    })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
    'data: [DONE]\n\n',
  ];
  globalThis.fetch = (async () => {
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream({
        start(c) {
          for (const ch of sseChunks) c.enqueue(encoder.encode(ch));
          c.close();
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
  }) as typeof fetch;
  try {
    const turn = await model!.stream!(
      [{ role: 'user', content: 'read both' }],
      [{ name: 'workspace.read', description: 'read', inputSchema: { type: 'object' } }],
    );
    assert.equal(turn.toolCalls.length, 2);
    assert.equal(turn.toolCalls[0]?.id, 'call_1');
    assert.equal(turn.toolCalls[0]?.arguments, '{"path":"a.ts"}');
    assert.equal(turn.toolCalls[1]?.id, 'call_2');
    assert.equal(turn.toolCalls[1]?.arguments, '{"path":"b.ts"}');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('AnthropicModel streaming captures thinking_delta, cumulative output_tokens, and non-object tool_use input guard', async () => {
  const model = new AnthropicModel({ apiKey: 'ant-key', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-6' });
  const originalFetch = globalThis.fetch;
  const sseChunks = [
    `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 50, output_tokens: 10 } } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Step 1. ' } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Step 2.' } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Answer' } })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 42 } })}\n\n`,
  ];
  let capturedBody: Record<string, unknown> = {};
  globalThis.fetch = (async (_url, init) => {
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream({
        start(c) {
          for (const ch of sseChunks) c.enqueue(encoder.encode(ch));
          c.close();
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
  }) as typeof fetch;
  try {
    let seenReasoning = '';
    const turn = await model.stream(
      [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'tc1', name: 'workspace.read', arguments: '[1,2,3]' }] },
        { role: 'tool', toolCallId: 'tc1', content: 'err' },
      ],
      [{ name: 'workspace.read', description: 'read', inputSchema: { type: 'object' } }],
      { onReasoningDelta: d => { seenReasoning += d; } },
    );
    assert.equal(turn.text, 'Answer');
    assert.equal(turn.reasoning, 'Step 1. Step 2.');
    assert.equal(seenReasoning, 'Step 1. Step 2.');
    assert.equal(turn.usage?.outputTokens, 42);
    const msgs = capturedBody.messages as Array<{ role: string; content: Array<{ type: string; input?: unknown }> }>;
    const toolUse = msgs.find(m => m.role === 'assistant')?.content.find(b => b.type === 'tool_use');
    assert.deepEqual(toolUse?.input, {});
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('compactMessages accounts for reasoningContent tokens and avoids ending on assistant role', async () => {
  const reasoning = 'r'.repeat(800);
  const toks = estimateTokens([{ role: 'assistant', content: 'ok', reasoningContent: reasoning }]);
  assert.ok(toks >= 200);

  const compacted = await compactMessages(
    [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'u1 '.repeat(100) },
      { role: 'assistant', content: 'a1 '.repeat(100) },
      { role: 'user', content: 'u2 '.repeat(100) },
      { role: 'assistant', content: 'a2 '.repeat(100) },
      { role: 'user', content: 'u3 '.repeat(100) },
      { role: 'assistant', content: 'final assistant before summary' },
    ],
    {
      maxTokens: 200,
      keepRecentMessages: 1,
      summarize: async () => 'Summary of prior work.',
    },
  );
  assert.equal(compacted.compacted, true);
  assert.equal(compacted.messages[compacted.messages.length - 1]?.role, 'user');
});

test('runAgentLoop fails closed when forceConfirmation callback throws', async () => {
  const root = join(tmpdir(), `harness-failclosed-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  const ws = new Workspace(root);
  const store = openGrantboundStore(ws);
  const { grantbound, coder } = createHarnessCup(ws, { store, approvalMode: 'autonomous' });
  let turn = 0;
  const model: LanguageModel = {
    async complete() {
      turn++;
      if (turn === 1) {
        return {
          text: '',
          toolCalls: [{ id: 'c1', name: 'workspace.write', arguments: JSON.stringify({ path: 'boom.txt', content: 'should not exist' }) }],
        };
      }
      return { text: 'Stopped.', toolCalls: [] };
    },
  };
  try {
    await store.ready;
    await ensureHarnessLayout(ws);
    const state = await loadHarnessState(ws, store);
    const session = new SessionLog(ws, 'sess-fc', store, coder.id);
    await runAgentLoop({
      grantbound,
      coder,
      workspace: ws,
      state,
      model,
      goal: 'write boom.txt',
      maxTurns: 3,
      session,
      forceConfirmation: () => { throw new Error('callback crash'); },
    });
    await assert.rejects(() => ws.readText('boom.txt'));
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('MCP URL validator blocks IPv4-mapped IMDS & non-loopback HTTP with secrets, and HTTP MCP client parses SSE responses', async () => {
  assert.throws(() => validateMcpServerUrl('http://[::ffff:a9fe:a9fe]/latest/meta-data'), /metadata|blocked/i);
  assert.throws(() => validateMcpServerUrl('http://remote.example.com/mcp', true), /MCP_SECRET_INSECURE_TRANSPORT|non-loopback http/i);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    const sse = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'ping', description: 'Ping' }] } })}\n\n`;
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
  try {
    const client = createHttpMcpClient('https://mcp.example.com/rpc', {}, 30_000, 8_000, async () => [{ address: '93.184.216.34' }]);
    const res = (await client.listTools()) as { tools?: Array<{ name: string }> };
    assert.equal(res.tools?.length, 1);
    assert.equal(res.tools?.[0]?.name, 'ping');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('voice SSRF blocks IPv4-mapped IMDS and listVoiceModels requires installed for active', async () => {
  await assert.rejects(
    () => transcribeAudio(
      Buffer.from('RIFF'),
      { engine: 'local-http', endpoint: 'http://[::ffff:169.254.169.254]/v1', allowRemoteEndpoint: true },
      { mimeType: 'audio/wav' },
    ),
    /blocked|metadata|private|loopback|https/i,
  );

  const models = listVoiceModels(
    { engine: 'local-cli', preset: 'whisper-cli', model: 'whisper-cpp-base-en' },
    {
      prereqs: {
        platform: 'linux',
        arch: 'x64',
        brew: null,
        uv: null,
        python3: null,
        whisperCli: null,
        parakeetMlx: null,
        mlxWhisper: null,
      },
    },
  );
  const baseModel = models.find(m => m.id === 'whisper-cpp-base-en');
  assert.ok(baseModel);
  assert.equal(baseModel.installed, false);
  assert.equal(baseModel.active, false);
});

test('Round 2 OS sandbox: bwrap PID/IPC/die-with-parent + mask order after workspace bind, and Seatbelt write deny + control-char rejection', () => {
  const args = buildBwrapArgs(homedir(), '/bin/sh', ['-c', 'echo ok'], false);
  assert.ok(args.includes('--unshare-pid'));
  assert.ok(args.includes('--unshare-ipc'));
  assert.ok(args.includes('--die-with-parent'));
  assert.ok(args.includes('--new-session'));
  const bindIdx = args.indexOf('--bind');
  assert.ok(bindIdx >= 0);
  // Every sensitive host dir/file masked with --tmpfs or /dev/null must appear AFTER the workspace --bind
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--tmpfs' && args[i + 1] && args[i + 1] !== '/tmp' && args[i + 1] !== '/var/tmp') {
      assert.ok(i > bindIdx, `expected sensitive --tmpfs ${args[i + 1]} after workspace --bind`);
    }
  }

  const sbpl = buildSeatbeltProfile('/tmp/ws-test', false);
  const allowWriteIdx = sbpl.indexOf('(allow file-write*');
  const denyWriteIdx = sbpl.lastIndexOf('(deny file-write*');
  assert.ok(denyWriteIdx > allowWriteIdx, 'Seatbelt must deny writes to sensitive dirs after allowing workspace writes');
  assert.throws(() => buildSeatbeltProfile('/tmp/bad\n(allow default)', false), /control character/i);
});

test('Round 2 workspace security: glob/grep block symlink escape, .harness write symlink blocked, and artifact:file:** write deny enforced', async () => {
  const root = join(tmpdir(), `harness-r2-ws-${randomUUID()}`);
  const outside = join(tmpdir(), `harness-r2-out-${randomUUID()}`);
  await mkdir(join(root, '.harness'), { recursive: true });
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(root, 'src', 'a.ts'), 'export const token = "ok";\n', 'utf8');
  await writeFile(join(outside, 'secret.ts'), 'export const token = "OUTSIDE_LEAK";\n', 'utf8');
  await symlink(outside, join(root, 'linked-out'));
  await symlink(join(root, '.harness'), join(root, 'linked-harness'));

  const ws = new Workspace(root);
  const store = openGrantboundStore(ws);
  const { grantbound, coder } = createHarnessCup(ws, { store, approvalMode: 'autonomous' });
  try {
    await store.ready;
    // 1. globWorkspace and grepWorkspace do not escape via symlinks
    const globbed = await globWorkspace(ws, '**/*.ts');
    assert.ok(globbed.includes('src/a.ts'));
    assert.equal(globbed.some(f => f.includes('linked-out') || f.includes('secret.ts')), false);
    const grepped = await grepWorkspace(ws, 'OUTSIDE_LEAK');
    assert.equal(grepped.length, 0);

    // 2. Writing through a symlink pointing into .harness/ is rejected
    const harnessWrite = await grantbound.execute({
      subject: coder,
      capability: 'workspace.write',
      input: { path: 'linked-harness/mcp.json', content: '{}' },
      context: { workspace: root },
    });
    assert.notEqual(harnessWrite.status, 'succeeded');

    // 3. Explicit deny create/update/delete on artifact:file:** ("Make workspace read-only") blocks workspace.write and workspace.edit
    grantbound.policy.replace({
      id: 'read-only-workspace',
      effect: 'deny',
      principal: { id: coder.id },
      operation: ['create', 'update', 'delete'],
      resource: { id: 'artifact:file:**' },
      priority: 35,
    });
    const blockedWrite = await grantbound.execute({
      subject: coder,
      capability: 'workspace.write',
      input: { path: 'new-file.txt', content: 'blocked' },
      context: { workspace: root },
    });
    assert.notEqual(blockedWrite.status, 'succeeded');
    const blockedEdit = await grantbound.execute({
      subject: coder,
      capability: 'workspace.edit',
      input: { path: 'src/a.ts', oldString: 'ok', newString: 'mutated' },
      context: { workspace: root },
    });
    assert.notEqual(blockedEdit.status, 'succeeded');
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('Round 2 hooks, CLI model validation, and MCP metadata aliases', async () => {
  // 1. onStop does not return allowStop=false when verifyOnStopCommand is denied by policy
  const root = join(tmpdir(), `harness-r2-hooks-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  const ws = new Workspace(root);
  const store = openGrantboundStore(ws);
  const { grantbound, coder } = createHarnessCup(ws, { store, approvalMode: 'ask' });
  try {
    await store.ready;
    grantbound.policy.replace({
      id: 'deny-bash-stop',
      effect: 'deny',
      principal: { id: coder.id },
      operation: 'execute',
      resource: { id: 'workspace.bash' },
      priority: 35,
    });
    const hooks = createDefaultHooks({
      workspace: ws,
      grantbound,
      subject: coder,
      verifyOnStopCommand: 'echo verify',
    });
    const res = await hooks.onStop!({
      turns: 1,
      text: 'All done',
      workspace: ws,
    });
    assert.notEqual(res?.allowStop, false, 'policy-denied verifyOnStopCommand must not force infinite retry loop');
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }

  // 2. CLI model name validator rejects flag injection & whitespace
  assert.equal(validateCliModelName('claude-sonnet-4-6'), 'claude-sonnet-4-6');
  assert.throws(() => validateCliModelName('--dangerously-skip-permissions'), /INVALID_CLI_MODEL/);
  assert.throws(() => validateCliModelName('sonnet; rm -rf /'), /INVALID_CLI_MODEL/);

  // 3. MCP metadata validator rejects trailing dot and metadata aliases
  assert.throws(() => validateMcpServerUrl('http://metadata.google.internal./computeMetadata/v1'), /metadata|blocked/i);
  assert.throws(() => validateMcpServerUrl('http://metadata.goog/'), /metadata|blocked/i);
  assert.throws(() => validateMcpServerUrl('http://instance-data/latest/meta-data'), /metadata|blocked/i);
});
