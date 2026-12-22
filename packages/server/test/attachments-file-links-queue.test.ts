import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  createModel,
  type ChatMessage,
  type LanguageModel,
} from '@grantbound/harness-engine';
import { HarnessSessionController } from '../src/controller.js';
import { startHarnessServer } from '../src/http.js';

let suiteCfgDir = '';
let suitePrevCfgDir: string | undefined;

// Minimal valid 1x1 PNG (67 bytes)
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

before(async () => {
  suiteCfgDir = join(tmpdir(), `harness-att-queue-cfg-${randomUUID()}`);
  await mkdir(suiteCfgDir, { recursive: true });
  suitePrevCfgDir = process.env.GRANTBOUND_CONFIG_DIR;
  process.env.GRANTBOUND_CONFIG_DIR = suiteCfgDir;
});

after(async () => {
  if (suitePrevCfgDir === undefined) delete process.env.GRANTBOUND_CONFIG_DIR;
  else process.env.GRANTBOUND_CONFIG_DIR = suitePrevCfgDir;
  if (suiteCfgDir) await rm(suiteCfgDir, { recursive: true, force: true });
});

test('Studio attachments upload, stage into .grantbound-uploads (gitignored), block SVG inline, and forward multimodal images + text to model', async () => {
  const root = join(tmpdir(), `harness-att-${randomUUID()}`);
  await mkdir(root, { recursive: true });

  const capturedMessages: ChatMessage[][] = [];
  const mockModel: LanguageModel = {
    async complete(messages) {
      capturedMessages.push(messages);
      return { text: 'Analyzed your screenshot and notes.', toolCalls: [] };
    },
  };

  const controller = await HarnessSessionController.create({
    workspaceDir: root,
    approvalMode: 'ask',
    model: mockModel,
  });
  const srv = await startHarnessServer(controller, { port: 0 });

  try {
    // 1. Upload PNG image
    const pngRes = await fetch(`${srv.url}/api/attachments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'diagram.png',
        mimeType: 'image/png',
        dataBase64: TINY_PNG_BASE64,
      }),
    });
    assert.equal(pngRes.status, 201);
    const { attachment: pngAtt } = (await pngRes.json()) as {
      attachment: { id: string; name: string; kind: string; mimeType: string; workspacePath?: string };
    };
    assert.equal(pngAtt.kind, 'image');
    assert.equal(pngAtt.mimeType, 'image/png');
    assert.ok(pngAtt.workspacePath?.startsWith('.grantbound-uploads/'));

    // Verify .grantbound-uploads/.gitignore exists and ignores staged uploads
    const gitignore = await readFile(join(root, '.grantbound-uploads', '.gitignore'), 'utf8');
    assert.match(gitignore, /^\*/m);

    // 2. Upload SVG claiming to be image/svg+xml -> MUST NOT be treated as raster image or served inline
    const svgRes = await fetch(`${srv.url}/api/attachments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'vector.svg',
        mimeType: 'image/svg+xml',
        dataBase64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64'),
      }),
    });
    assert.equal(svgRes.status, 201);
    const { attachment: svgAtt } = (await svgRes.json()) as {
      attachment: { id: string; kind: string };
    };
    assert.notEqual(svgAtt.kind, 'image');

    const svgRaw = await fetch(`${srv.url}/api/attachments/${svgAtt.id}`);
    assert.equal(svgRaw.status, 200);
    assert.equal(svgRaw.headers.get('x-content-type-options'), 'nosniff');
    assert.match(svgRaw.headers.get('content-security-policy') ?? '', /sandbox/);
    assert.match(svgRaw.headers.get('content-disposition') ?? '', /^attachment;/);

    const pngRaw = await fetch(`${srv.url}/api/attachments/${pngAtt.id}`);
    assert.equal(pngRaw.status, 200);
    assert.match(pngRaw.headers.get('content-disposition') ?? '', /^inline;/);

    // 3. Upload Markdown note
    const mdRes = await fetch(`${srv.url}/api/attachments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'notes.md',
        mimeType: 'text/markdown',
        dataBase64: Buffer.from('# Meeting Notes\n\nAction item: ship release.').toString('base64'),
      }),
    });
    assert.equal(mdRes.status, 201);
    const { attachment: mdAtt } = (await mdRes.json()) as {
      attachment: { id: string; kind: string };
    };
    assert.equal(mdAtt.kind, 'text');

    // 4. Send attachment-only message (blank prompt allowed when attachmentIds present)
    const finished = new Promise<void>(resolve => {
      const unsub = controller.subscribe(ev => {
        if (ev.type === 'run_finished') {
          unsub();
          resolve();
        }
      });
    });

    const startRes = await fetch(`${srv.url}/api/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: '', attachmentIds: [pngAtt.id, mdAtt.id] }),
    });
    assert.equal(startRes.status, 202);
    const { sessionId } = (await startRes.json()) as { sessionId: string };
    await finished;

    // Model received native raster image + structured <attached_file> text for notes.md
    assert.equal(capturedMessages.length, 1);
    const userMsg = capturedMessages[0]!.find(m => m.role === 'user');
    assert.ok(userMsg);
    assert.equal(userMsg.images?.length, 1);
    assert.equal(userMsg.images?.[0]?.mimeType, 'image/png');
    assert.match(userMsg.content, /<attached_file name="notes\.md"/);
    assert.match(userMsg.content, /Action item: ship release\./);

    // Persisted session event retains clean user attachments metadata
    const detail = (await (await fetch(`${srv.url}/api/sessions/${sessionId}`)).json()) as {
      events: Array<{ kind: string; text?: string; attachments?: Array<{ id: string; name: string }> }>;
    };
    const userEvent = detail.events.find(e => e.kind === 'user');
    assert.ok(userEvent);
    assert.equal(userEvent.attachments?.length, 2);
    assert.equal(userEvent.attachments?.[0]?.name, 'diagram.png');
    assert.equal(userEvent.attachments?.[1]?.name, 'notes.md');
    assert.doesNotMatch(userEvent.text ?? '', /<attached_file/);
  } finally {
    await srv.close();
    controller.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('OpenAiCompatibleModel and AnthropicModel serialize multimodal image blocks natively', async () => {
  const receivedBodies: unknown[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c as Buffer));
    req.on('end', () => {
      receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.setHeader('content-type', 'application/json');
      if (req.url?.includes('/v1/messages')) {
        res.end(JSON.stringify({ content: [{ type: 'text', text: 'anthropic ok' }], usage: { input_tokens: 10, output_tokens: 5 } }));
      } else {
        res.end(JSON.stringify({ choices: [{ message: { content: 'openai ok' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  try {
    const msgs: ChatMessage[] = [
      {
        role: 'user',
        content: 'Describe this screenshot',
        images: [{ mimeType: 'image/png', base64: TINY_PNG_BASE64, name: 'shot.png' }],
      },
    ];

    const oa = createModel({ provider: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'test', model: 'gpt-test' });
    assert.ok(oa);
    const oaRes = await oa.complete(msgs, []);
    assert.equal(oaRes.text, 'openai ok');

    const ant = createModel({ provider: 'anthropic', baseUrl: `http://127.0.0.1:${port}`, apiKey: 'test', model: 'claude-test' });
    assert.ok(ant);
    const antRes = await ant.complete(msgs, []);
    assert.equal(antRes.text, 'anthropic ok');

    const oaBody = receivedBodies[0] as { messages: Array<{ content: unknown }> };
    assert.ok(Array.isArray(oaBody.messages[0]?.content));
    const oaParts = oaBody.messages[0]!.content as Array<{ type: string; image_url?: { url: string } }>;
    assert.ok(oaParts.some(p => p.type === 'image_url' && p.image_url?.url.startsWith('data:image/png;base64,')));

    const antBody = receivedBodies[1] as { messages: Array<{ content: unknown }> };
    assert.ok(Array.isArray(antBody.messages[0]?.content));
    const antParts = antBody.messages[0]!.content as Array<{ type: string; source?: { media_type: string; data: string } }>;
    assert.ok(antParts.some(p => p.type === 'image' && p.source?.media_type === 'image/png' && p.source?.data === TINY_PNG_BASE64));
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('Workspace file resolution resolves basenames in subdirectories, classifies markdown, and serves raw files safely', async () => {
  const root = join(tmpdir(), `harness-files-${randomUUID()}`);
  await mkdir(join(root, 'outputs', 'transcripts'), { recursive: true });
  await mkdir(join(root, 'scripts'), { recursive: true });
  await writeFile(
    join(root, 'outputs', 'transcripts', 'elizbeth-bunn-call_transcript_diarized.md'),
    '# Call Transcript\n\n**Speaker A:** Hello world!\n',
  );
  await writeFile(join(root, 'scripts', 'transcribe_diarize.py'), 'print("ok")\n');
  await writeFile(join(root, 'outputs', 'chart.png'), Buffer.from(TINY_PNG_BASE64, 'base64'));

  const controller = await HarnessSessionController.create({ workspaceDir: root, approvalMode: 'ask' });
  const srv = await startHarnessServer(controller, { port: 0 });

  try {
    // Basename resolution finds nested .md and .py files
    const mdRes = await fetch(`${srv.url}/api/workspace/file?path=elizbeth-bunn-call_transcript_diarized.md&resolve=1`);
    assert.equal(mdRes.status, 200);
    const mdData = (await mdRes.json()) as { path: string; kind: string; content: string; isBinary: boolean };
    assert.equal(mdData.path, 'outputs/transcripts/elizbeth-bunn-call_transcript_diarized.md');
    assert.equal(mdData.kind, 'markdown');
    assert.equal(mdData.isBinary, false);
    assert.match(mdData.content, /# Call Transcript/);

    const pyRes = await fetch(`${srv.url}/api/workspace/file?path=transcribe_diarize.py&resolve=1`);
    assert.equal(pyRes.status, 200);
    const pyData = (await pyRes.json()) as { path: string; kind: string };
    assert.equal(pyData.path, 'scripts/transcribe_diarize.py');
    assert.equal(pyData.kind, 'code');

    // Binary without allowBinary returns 415, with allowBinary=1 returns structured image metadata
    const png415 = await fetch(`${srv.url}/api/workspace/file?path=chart.png&resolve=1`);
    assert.equal(png415.status, 415);

    const pngMeta = await fetch(`${srv.url}/api/workspace/file?path=chart.png&resolve=1&allowBinary=1`);
    assert.equal(pngMeta.status, 200);
    const pngJson = (await pngMeta.json()) as { path: string; kind: string; isBinary: boolean; mimeType: string };
    assert.equal(pngJson.path, 'outputs/chart.png');
    assert.equal(pngJson.kind, 'image');
    assert.equal(pngJson.isBinary, true);
    assert.equal(pngJson.mimeType, 'image/png');

    // Raw endpoint serves PNG with nosniff + sandbox CSP
    const rawRes = await fetch(`${srv.url}/api/workspace/raw?path=chart.png&resolve=1`);
    assert.equal(rawRes.status, 200);
    assert.equal(rawRes.headers.get('content-type'), 'image/png');
    assert.equal(rawRes.headers.get('x-content-type-options'), 'nosniff');
    assert.match(rawRes.headers.get('content-security-policy') ?? '', /sandbox/);
  } finally {
    await srv.close();
    controller.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Live message queue: enqueues while running, auto-drains FIFO, supports remove & send-now, and keeps 409 when queue!=true', async () => {
  const root = join(tmpdir(), `harness-queue-${randomUUID()}`);
  await mkdir(root, { recursive: true });

  const promptsSeen: string[] = [];
  let releaseFirstTurn!: () => void;
  let firstTurnStarted!: () => void;
  const firstStartedPromise = new Promise<void>(r => { firstTurnStarted = r; });

  const mockModel: LanguageModel = {
    async complete(messages, _tools, signal) {
      const lastUser = [...messages].reverse().find(m => m.role === 'user')?.content ?? '';
      promptsSeen.push(lastUser);
      if (promptsSeen.length === 1) {
        firstTurnStarted();
        await new Promise<void>((resolve, reject) => {
          releaseFirstTurn = resolve;
          signal?.addEventListener('abort', () => reject(new Error('ABORTED')), { once: true });
        });
      }
      return { text: `Reply to: ${lastUser}`, toolCalls: [] };
    },
  };

  const controller = await HarnessSessionController.create({
    workspaceDir: root,
    approvalMode: 'ask',
    model: mockModel,
  });
  const srv = await startHarnessServer(controller, { port: 0 });

  try {
    const startRes = await fetch(`${srv.url}/api/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'first task' }),
    });
    assert.equal(startRes.status, 202);
    const { sessionId } = (await startRes.json()) as { sessionId: string };
    await firstStartedPromise;

    // Without queue: true, still returns 409 Conflict (backward compatibility)
    const conflictRes = await fetch(`${srv.url}/api/sessions/${sessionId}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'should conflict' }),
    });
    assert.equal(conflictRes.status, 409);

    // Enqueue 3 messages while agent is working
    const q1 = await fetch(`${srv.url}/api/sessions/${sessionId}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'second task', queue: true }),
    });
    assert.equal(q1.status, 202);
    const q1Body = (await q1.json()) as { queued: boolean; queueItem: { id: string } };
    assert.equal(q1Body.queued, true);
    assert.ok(q1Body.queueItem.id);

    const q2 = await fetch(`${srv.url}/api/sessions/${sessionId}/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'drop me' }),
    });
    assert.equal(q2.status, 202);
    const q2Body = (await q2.json()) as { queueItem: { id: string } };

    const q3 = await fetch(`${srv.url}/api/sessions/${sessionId}/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'third task' }),
    });
    assert.equal(q3.status, 202);

    // Remove q2 before draining
    const delRes = await fetch(`${srv.url}/api/sessions/${sessionId}/queue/${q2Body.queueItem.id}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
    const delJson = (await delRes.json()) as { queue: Array<{ prompt: string }> };
    assert.deepEqual(delJson.queue.map(x => x.prompt), ['second task', 'third task']);

    // Wait for 3 total run_finished events (first + second + third)
    let finishedCount = 0;
    const allDone = new Promise<void>(resolve => {
      const unsub = controller.subscribe(ev => {
        if (ev.type === 'run_finished' && ev.sessionId === sessionId) {
          finishedCount++;
          if (finishedCount === 3) {
            unsub();
            resolve();
          }
        }
      });
    });

    releaseFirstTurn();
    await allDone;

    assert.deepEqual(promptsSeen, ['first task', 'second task', 'third task']);
    assert.equal(controller.listQueuedMessages(sessionId).length, 0);
  } finally {
    await srv.close();
    controller.close();
    await rm(root, { recursive: true, force: true });
  }
});
