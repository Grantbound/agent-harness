import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { denyByDefault, subject } from '@grantbound/core';
import { AcpServer, ACP_PROTOCOL_VERSION, type AcpBackend, type AcpSessionUpdate } from '../src/acp.js';
import {
  BackgroundTaskManager,
  detectLocalUrls,
  registerBackgroundTaskCapabilities,
  scrubProcessEnv,
} from '../src/bg-tasks.js';
import { allowCapabilitiesFor } from '../src/grants.js';
import {
  LspClient,
  WorkspaceCodeIntelligence,
  parseTscDiagnostics,
  registerCodeIntelCapabilities,
} from '../src/lsp-client.js';
import {
  deleteConditionalRule,
  discoverHierarchicalAgentsMd,
  listAllSkillsWithScope,
  listConditionalRules,
  loadHooksConfig,
  matchGlobPattern,
  readSkillResource,
  registerSkillResourceCapability,
  resolveActiveRules,
  runHookEvent,
  saveConditionalRule,
  saveHooksConfig,
} from '../src/rules-hooks.js';
import { Workspace } from '../src/workspace.js';

async function createTempDir(prefix: string): Promise<string> {
  const dir = join(tmpdir(), `${prefix}-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  return dir;
}

function makeLspFrame(payload: Record<string, unknown>): Buffer {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii'), body]);
}

function createFramedLspReader(stream: PassThrough, onMessage: (msg: Record<string, unknown>) => void): void {
  let buf: Buffer = Buffer.alloc(0);
  stream.on('data', (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    while (true) {
      const headerEnd = buf.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const header = buf.subarray(0, headerEnd).toString('ascii');
      const m = /content-length\s*:\s*(\d+)/i.exec(header);
      if (!m) return;
      const len = Number.parseInt(m[1]!, 10);
      const bodyStart = headerEnd + 4;
      if (buf.length < bodyStart + len) return;
      const json = buf.subarray(bodyStart, bodyStart + len).toString('utf8');
      buf = buf.subarray(bodyStart + len);
      onMessage(JSON.parse(json) as Record<string, unknown>);
    }
  });
}

// ===========================================================================
// 1. Code Intelligence (LSP Client + WorkspaceCodeIntelligence + Capabilities)
// ===========================================================================

test('WorkspaceCodeIntelligence: finds symbols, definitions, and references across languages and skips ignored dirs', async () => {
  const root = await createTempDir('code-intel');
  try {
    const ws = new Workspace(root);
    await ws.writeText(
      'src/math.ts',
      [
        'export interface Vector2D {',
        '  x: number;',
        '  y: number;',
        '}',
        '',
        'export type Scalar = number;',
        '',
        'export class Calculator {',
        '  addNumbers(a: number, b: number): number {',
        '    return a + b;',
        '  }',
        '}',
        '',
        'export function computeHypotenuse(v: Vector2D): number {',
        '  return Math.sqrt(v.x * v.x + v.y * v.y);',
        '}',
      ].join('\n'),
    );
    await ws.writeText(
      'src/app.ts',
      [
        "import { computeHypotenuse, Calculator, type Vector2D } from './math.js';",
        'const vec: Vector2D = { x: 3, y: 4 };',
        'const calc = new Calculator();',
        'export const total = computeHypotenuse(vec) + calc.addNumbers(1, 2);',
      ].join('\n'),
    );
    await ws.writeText(
      'scripts/helper.py',
      [
        'class PythonWorker:',
        '    def process_batch(self, items):',
        '        return len(items)',
        '',
        'def run_pipeline():',
        '    return PythonWorker().process_batch([1, 2])',
      ].join('\n'),
    );
    await ws.writeText(
      'cmd/main.go',
      [
        'package main',
        'type GoServer struct { Port int }',
        'func StartGoServer(s GoServer) {}',
      ].join('\n'),
    );
    await ws.writeText(
      'crates/lib.rs',
      [
        'pub struct RustEngine {}',
        'pub fn boot_rust_engine() -> RustEngine { RustEngine {} }',
      ].join('\n'),
    );
    // Ignored directories must not appear in results
    await ws.writeText('node_modules/pkg/index.ts', 'export function computeHypotenuse() { return 0; }\n');
    await ws.writeText('dist/math.js', 'export function computeHypotenuse() { return 0; }\n');
    await mkdir(join(root, '.harness'), { recursive: true });
    await writeFile(join(root, '.harness', 'secret.ts'), 'export function computeHypotenuse() {}\n', 'utf8');

    const intel = new WorkspaceCodeIntelligence();

    const syms = await intel.findSymbols(root, 'computeHypotenuse');
    assert.equal(syms.length, 1);
    assert.equal(syms[0]?.file, 'src/math.ts');
    assert.equal(syms[0]?.kind, 'function');
    assert.equal(syms[0]?.line, 14);

    // Multi-language symbol discovery
    const pySyms = await intel.findSymbols(root, 'PythonWorker');
    assert.ok(pySyms.some(s => s.file === 'scripts/helper.py' && s.kind === 'class'));
    const goSyms = await intel.findSymbols(root, 'GoServer');
    assert.ok(goSyms.some(s => s.file === 'cmd/main.go' && s.kind === 'struct'));
    const rsSyms = await intel.findSymbols(root, 'boot_rust_engine');
    assert.ok(rsSyms.some(s => s.file === 'crates/lib.rs' && s.kind === 'function'));
    const methodSyms = await intel.findSymbols(root, 'addNumbers');
    assert.ok(methodSyms.some(s => s.file === 'src/math.ts' && s.kind === 'method'));

    // Definitions & references
    const defs = await intel.findDefinition(root, 'Vector2D');
    assert.equal(defs.length, 1);
    assert.equal(defs[0]?.file, 'src/math.ts');
    assert.equal(defs[0]?.line, 1);

    const refs = await intel.findReferences(root, 'computeHypotenuse');
    assert.equal(refs.length, 3); // definition in math.ts + import & call in app.ts
    assert.ok(refs.every(r => !r.file.startsWith('node_modules') && !r.file.startsWith('dist') && !r.file.startsWith('.harness')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('LspClient: JSON-RPC 2.0 Content-Length framing, split chunks, diagnostics, definition, references, shutdown', async () => {
  const root = await createTempDir('lsp-mock');
  try {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    const fileA = join(root, 'src', 'a.ts');
    const uriA = pathToFileURL(fileA).href;
    const receivedMethods: string[] = [];

    createFramedLspReader(clientToServer, msg => {
      const method = String(msg.method ?? '');
      receivedMethods.push(method);
      const id = msg.id;

      if (method === 'initialize') {
        const frame = makeLspFrame({
          jsonrpc: '2.0',
          id,
          result: { capabilities: { definitionProvider: true, referencesProvider: true, workspaceSymbolProvider: true } },
        });
        // Deliver split across two chunks to test reassembly
        serverToClient.write(frame.subarray(0, 12));
        serverToClient.write(frame.subarray(12));
      } else if (method === 'textDocument/didOpen') {
        serverToClient.write(
          makeLspFrame({
            jsonrpc: '2.0',
            method: 'textDocument/publishDiagnostics',
            params: {
              uri: uriA,
              diagnostics: [
                {
                  range: { start: { line: 4, character: 2 }, end: { line: 4, character: 8 } },
                  severity: 1,
                  code: 'TS2322',
                  source: 'tsserver',
                  message: "Type 'string' is not assignable to type 'number' — café",
                },
              ],
            },
          }),
        );
      } else if (method === 'textDocument/definition') {
        serverToClient.write(
          makeLspFrame({
            jsonrpc: '2.0',
            id,
            result: { uri: uriA, range: { start: { line: 0, character: 16 }, end: { line: 0, character: 24 } } },
          }),
        );
      } else if (method === 'textDocument/references') {
        serverToClient.write(
          makeLspFrame({
            jsonrpc: '2.0',
            id,
            result: [
              { uri: uriA, range: { start: { line: 0, character: 16 }, end: { line: 0, character: 24 } } },
              { uri: uriA, range: { start: { line: 10, character: 4 }, end: { line: 10, character: 12 } } },
            ],
          }),
        );
      } else if (method === 'workspace/symbol') {
        serverToClient.write(
          makeLspFrame({
            jsonrpc: '2.0',
            id,
            result: [
              {
                name: 'LspSymbolFn',
                kind: 12,
                location: { uri: uriA, range: { start: { line: 0, character: 16 }, end: { line: 0, character: 27 } } },
              },
            ],
          }),
        );
      } else if (method === 'shutdown') {
        serverToClient.write(makeLspFrame({ jsonrpc: '2.0', id, result: null }));
      }
    });

    const client = new LspClient({ input: serverToClient, output: clientToServer });
    await client.initialize(root);
    assert.equal(client.isInitialized, true);

    const diagPromise = new Promise<void>(resolve => client.once('diagnostics', () => resolve()));
    client.didOpen(fileA, 'typescript', 'export function LspSymbolFn() {}');
    await diagPromise;

    const intel = new WorkspaceCodeIntelligence({ lspClient: client });
    const diags = await intel.getDiagnostics(root);
    assert.equal(diags.length, 1);
    assert.equal(diags[0]?.file, 'src/a.ts');
    assert.equal(diags[0]?.line, 5);
    assert.equal(diags[0]?.column, 3);
    assert.equal(diags[0]?.severity, 'error');
    assert.equal(diags[0]?.code, 'TS2322');
    assert.match(diags[0]?.message ?? '', /café/);

    const syms = await intel.findSymbols(root, 'LspSymbolFn');
    assert.equal(syms.length, 1);
    assert.equal(syms[0]?.name, 'LspSymbolFn');
    assert.equal(syms[0]?.kind, 'function');

    const locs = await client.definition(fileA, 0, 16);
    assert.equal(locs.length, 1);
    const refs = await client.references(fileA, 0, 16);
    assert.equal(refs.length, 2);

    await client.shutdown();
    assert.equal(client.isConnected, false);
    assert.ok(receivedMethods.includes('shutdown'));
    assert.ok(receivedMethods.includes('exit'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('parseTscDiagnostics & registerCodeIntelCapabilities via Grantbound cup', async () => {
  const root = await createTempDir('code-intel-cap');
  try {
    const parsed = parseTscDiagnostics(
      [
        'src/index.ts(12,5): error TS2345: Argument of type "string" is not assignable.',
        'src/util.ts:4:10 - warning TS6133: Unused variable x.',
      ].join('\n'),
      root,
    );
    assert.equal(parsed.length, 2);
    assert.deepEqual(parsed[0], {
      file: 'src/index.ts',
      line: 12,
      column: 5,
      severity: 'error',
      code: 'TS2345',
      message: 'Argument of type "string" is not assignable.',
      source: 'tsc',
    });
    assert.equal(parsed[1]?.severity, 'warning');
    assert.equal(parsed[1]?.code, 'TS6133');

    const ws = new Workspace(root);
    await ws.writeText('src/demo.ts', 'export function greetUser(name: string) { return `hi ${name}`; }\nconst x = greetUser("a");\n');

    const cup = denyByDefault();
    const caps = registerCodeIntelCapabilities(cup, ws);
    assert.deepEqual(
      caps.map(c => [c.id, c.risk]),
      [
        ['workspace.diagnostics', 'low'],
        ['workspace.symbols', 'low'],
        ['workspace.definition', 'low'],
        ['workspace.references', 'low'],
      ],
    );

    const coder = subject('agent:coder', { role: 'coder' }, true);
    allowCapabilitiesFor(cup, coder.id, caps.map(c => c.id));

    const symExec = await cup.executeWithResult({
      subject: coder,
      capability: 'workspace.symbols',
      input: { query: 'greetUser' },
      purpose: 'test',
      context: { channel: 'test' },
    });
    assert.equal(symExec.receipt.status, 'succeeded');
    const symRes = symExec.result as { count: number; symbols: Array<{ name: string }> };
    assert.equal(symRes.count, 1);
    assert.equal(symRes.symbols[0]?.name, 'greetUser');

    const defExec = await cup.executeWithResult({
      subject: coder,
      capability: 'workspace.definition',
      input: { symbol: 'greetUser' },
      purpose: 'test',
      context: { channel: 'test' },
    });
    assert.equal(defExec.receipt.status, 'succeeded');
    assert.equal((defExec.result as { count: number }).count, 1);

    const refExec = await cup.executeWithResult({
      subject: coder,
      capability: 'workspace.references',
      input: { symbol: 'greetUser' },
      purpose: 'test',
      context: { channel: 'test' },
    });
    assert.equal(refExec.receipt.status, 'succeeded');
    assert.equal((refExec.result as { count: number }).count, 2);

    const diagExec = await cup.executeWithResult({
      subject: coder,
      capability: 'workspace.diagnostics',
      input: {},
      purpose: 'test',
      context: { channel: 'test' },
    });
    assert.equal(diagExec.receipt.status, 'succeeded');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ===========================================================================
// 2. Background Shell Tasks (BackgroundTaskManager + Capabilities)
// ===========================================================================

test('BackgroundTaskManager: start, env scrubbing, URL/port detection, output tail, ring buffer cap, and graceful stop', async () => {
  const root = await createTempDir('bg-tasks');
  const prevSecret = process.env.TEST_DUMMY_API_KEY;
  process.env.TEST_DUMMY_API_KEY = 'super-secret-value-123';

  const manager = new BackgroundTaskManager({
    defaultCwd: root,
    redact: text => text.replace(/TOP_SECRET_MARKER/g, '[REDACTED]'),
  });

  try {
    // 1. Verify scrubProcessEnv removes secret env vars
    const scrubbed = scrubProcessEnv(process.env);
    assert.equal(scrubbed.TEST_DUMMY_API_KEY, undefined);

    // 2. Verify URL/port detection helper
    const detected = detectLocalUrls('Server ready at http://127.0.0.1:4110/app and listening on port 5173');
    assert.ok(detected.ports.includes(4110));
    assert.ok(detected.ports.includes(5173));
    assert.ok(detected.urls.some(u => u.includes('4110')));
    assert.ok(detected.urls.some(u => u === 'http://localhost:5173'));

    // 3. Long-running server simulation: port detection, secret redaction, env scrub, stop()
    const updates: string[] = [];
    let urlDetectedResolve!: () => void;
    const urlDetected = new Promise<void>(r => {
      urlDetectedResolve = r;
    });

    manager.on('update', (ev: { task: { urls: string[] }; chunk?: string }) => {
      if (ev.chunk) updates.push(ev.chunk);
      if (ev.task.urls.length > 0) urlDetectedResolve();
    });

    const task = manager.start({
      label: 'dev-server',
      command: 'echo "ENV_CHECK=${TEST_DUMMY_API_KEY:-scrubbed}"; echo "SECRET=TOP_SECRET_MARKER"; echo "Local: http://localhost:3456/"; sleep 30',
    });
    assert.equal(task.status, 'running');
    assert.ok(task.pid && task.pid > 0);

    await urlDetected;
    const live = manager.get(task.id);
    assert.ok(live);
    assert.ok(live.urls.includes('http://localhost:3456/'));
    assert.ok(live.ports.includes(3456));

    const out = manager.getOutput(task.id);
    assert.match(out.output, /ENV_CHECK=scrubbed/);
    assert.match(out.output, /SECRET=\[REDACTED\]/);
    assert.equal(out.output.includes('TOP_SECRET_MARKER'), false);

    const tailed = manager.getOutput(task.id, 2);
    assert.ok(tailed.output.split('\n').length <= 2);

    const stopped = await manager.stop(task.id, 300);
    assert.equal(stopped.status, 'stopped');
    assert.ok(updates.length > 0);

    // 4. Ring buffer truncation cap + exit event
    const exitedPromise = new Promise<{ exitCode: number | null }>(resolve => {
      manager.once('exit', (ev: { exitCode: number | null }) => resolve(ev));
    });
    const noisy = manager.start({
      label: 'ring-test',
      maxOutputBytes: 2048,
      command: 'node -e "process.stdout.write(\'A\'.repeat(4000) + \'END_MARKER\\n\')"',
    });
    const exitEv = await exitedPromise;
    assert.equal(exitEv.exitCode, 0);
    const noisyRecord = manager.get(noisy.id);
    assert.equal(noisyRecord?.status, 'exited');
    const noisyOut = manager.getOutput(noisy.id);
    assert.equal(noisyOut.truncated, true);
    assert.ok(Buffer.byteLength(noisyOut.output, 'utf8') <= 2048);
    assert.match(noisyOut.output, /END_MARKER/);
  } finally {
    await manager.stopAll();
    if (prevSecret === undefined) delete process.env.TEST_DUMMY_API_KEY;
    else process.env.TEST_DUMMY_API_KEY = prevSecret;
    await rm(root, { recursive: true, force: true });
  }
});

test('registerBackgroundTaskCapabilities registers expected risk tiers and works via Grantbound cup', async () => {
  const root = await createTempDir('bg-cap');
  const manager = new BackgroundTaskManager({ defaultCwd: root });
  try {
    const ws = new Workspace(root);
    const cup = denyByDefault();
    const caps = registerBackgroundTaskCapabilities(cup, manager, ws);
    assert.deepEqual(
      caps.map(c => [c.id, c.risk]),
      [
        ['workspace.bg_start', 'high'],
        ['workspace.bg_status', 'low'],
        ['workspace.bg_output', 'low'],
        ['workspace.bg_stop', 'medium'],
      ],
    );

    const coder = subject('agent:coder', { role: 'coder' }, true);
    allowCapabilitiesFor(cup, coder.id, caps.map(c => c.id));

    const started = await cup.executeWithResult({
      subject: coder,
      capability: 'workspace.bg_start',
      input: { command: 'echo "bg-hello"; sleep 20', label: 'cap-test' },
      purpose: 'test',
      context: { channel: 'test' },
    });
    assert.equal(started.receipt.status, 'succeeded');
    const taskId = (started.result as { task: { id: string } }).task.id;

    const status = await cup.executeWithResult({
      subject: coder,
      capability: 'workspace.bg_status',
      input: { id: taskId },
      purpose: 'test',
      context: { channel: 'test' },
    });
    assert.equal(status.receipt.status, 'succeeded');
    assert.equal((status.result as { task: { status: string } }).task.status, 'running');

    const outputRes = await cup.executeWithResult({
      subject: coder,
      capability: 'workspace.bg_output',
      input: { id: taskId, tailLines: 5 },
      purpose: 'test',
      context: { channel: 'test' },
    });
    assert.equal(outputRes.receipt.status, 'succeeded');
    assert.equal((outputRes.result as { id: string }).id, taskId);

    const stopped = await cup.executeWithResult({
      subject: coder,
      capability: 'workspace.bg_stop',
      input: { id: taskId },
      purpose: 'test',
      context: { channel: 'test' },
    });
    assert.equal(stopped.receipt.status, 'succeeded');
    assert.equal((stopped.result as { task: { status: string } }).task.status, 'stopped');
  } finally {
    await manager.stopAll();
    await rm(root, { recursive: true, force: true });
  }
});

// ===========================================================================
// 3. Declarative Hooks, Conditional Rules & Scoped Skills
// ===========================================================================

test('Declarative hooks (.harness/hooks.json): save, load, matcher filtering, stdin payload, and blocking', async () => {
  const root = await createTempDir('hooks-test');
  try {
    // Missing file returns empty hooks
    const empty = await loadHooksConfig(root);
    assert.deepEqual(empty, { hooks: {} });

    await saveHooksConfig(root, {
      hooks: {
        preTool: [
          {
            id: 'inspect-payload',
            matcher: 'workspace.*',
            command: 'node -e "const d = JSON.parse(require(\'fs\').readFileSync(0,\'utf8\')); console.log(d.event + \':\' + d.payload.tool + \':\' + process.env.GRANTBOUND_HOOK_ID);"',
            enabled: true,
          },
          {
            id: 'disabled-hook',
            matcher: '*',
            command: 'exit 2',
            enabled: false,
          },
          {
            id: 'block-rm',
            matcher: 'workspace.bash',
            command: 'node -e "const d = JSON.parse(require(\'fs\').readFileSync(0,\'utf8\')); if (String(d.payload.command || \'\').includes(\'danger\')) { console.log(JSON.stringify({ allow: false, reason: \'dangerous bash blocked\' })); }"',
            enabled: true,
          },
        ],
        postEdit: [
          {
            id: 'ts-check',
            matcher: '**/*.ts',
            command: 'echo "checked-ts"',
            enabled: true,
          },
          {
            id: 'fail-exit',
            matcher: 'broken.ts',
            command: 'echo "lint failed" >&2; exit 2',
            enabled: true,
          },
        ],
      },
    });

    const loaded = await loadHooksConfig(root);
    assert.equal(loaded.hooks.preTool?.length, 3);
    assert.equal(loaded.hooks.postEdit?.length, 2);

    // Passing preTool
    const passRes = await runHookEvent(root, 'preTool', { tool: 'workspace.read', path: 'src/a.ts' });
    assert.equal(passRes.passed, true);
    assert.equal(passRes.blocked, false);
    assert.equal(passRes.results.length, 1); // disabled-hook skipped, block-rm unmatched
    assert.match(passRes.output, /preTool:workspace\.read:inspect-payload/);

    // Blocking preTool via JSON decision
    const blockJson = await runHookEvent(root, 'preTool', { tool: 'workspace.bash', command: 'echo danger' });
    assert.equal(blockJson.passed, false);
    assert.equal(blockJson.blocked, true);
    assert.equal(blockJson.reason, 'dangerous bash blocked');

    // Blocking postEdit via exit code 2
    const blockExit = await runHookEvent(root, 'postEdit', { path: 'broken.ts' });
    assert.equal(blockExit.passed, false);
    assert.equal(blockExit.blocked, true);
    assert.match(blockExit.reason ?? '', /lint failed/);

    // Non-matching glob does not run
    const noMatch = await runHookEvent(root, 'postEdit', { path: 'README.md' });
    assert.equal(noMatch.results.length, 0);
    assert.equal(noMatch.passed, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Conditional rules (.harness/rules/*.md) glob matching & hierarchical AGENTS.md discovery', async () => {
  const root = await createTempDir('rules-test');
  try {
    assert.equal(matchGlobPattern('**/*.ts', 'index.ts'), true);
    assert.equal(matchGlobPattern('**/*.ts', 'src/nested/a.ts'), true);
    assert.equal(matchGlobPattern('src/*.ts', 'src/nested/a.ts'), false);
    assert.equal(matchGlobPattern('src/**/*.{ts,tsx}', 'src/ui/Button.tsx'), true);

    await saveConditionalRule(
      root,
      'global-safety',
      [
        '---',
        'description: Always enforce strict typing',
        'activation: always_on',
        '---',
        'Never use `any` without justification.',
      ].join('\n'),
    );
    await saveConditionalRule(
      root,
      'frontend-react',
      [
        '---',
        'description: React component standards',
        'activation: glob',
        'globs:',
        '  - "apps/web/**/*.tsx"',
        '  - "packages/ui/*.tsx"',
        '---',
        'Use functional components and accessible ARIA attributes.',
      ].join('\n'),
    );
    await saveConditionalRule(
      root,
      'migration-guide',
      [
        '---',
        'description: Apply when editing database migrations',
        'activation: model_decision',
        '---',
        'Always write reversible up/down SQL migrations.',
      ].join('\n'),
    );

    // Reject path traversal in rule name
    await assert.rejects(() => saveConditionalRule(root, '../escape', 'bad'), /INVALID_RULE_NAME/);

    const listed = await listConditionalRules(root);
    assert.equal(listed.length, 3);

    const resolvedNoUi = await resolveActiveRules(root, ['packages/engine/src/index.ts']);
    assert.equal(resolvedNoUi.alwaysOn.length, 1);
    assert.equal(resolvedNoUi.matchedGlob.length, 0);
    assert.equal(resolvedNoUi.modelDecision.length, 1);
    assert.deepEqual(resolvedNoUi.active.map(r => r.name), ['global-safety']);

    const resolvedWithUi = await resolveActiveRules(root, ['apps/web/src/App.tsx']);
    assert.deepEqual(resolvedWithUi.matchedGlob.map(r => r.name), ['frontend-react']);
    assert.deepEqual(resolvedWithUi.active.map(r => r.name).sort(), ['frontend-react', 'global-safety']);

    const deleted = await deleteConditionalRule(root, 'migration-guide');
    assert.equal(deleted, true);
    assert.equal(await deleteConditionalRule(root, 'migration-guide'), false);

    // Hierarchical AGENTS.md discovery
    await writeFile(join(root, 'AGENTS.md'), '# Root AGENTS\n', 'utf8');
    await mkdir(join(root, 'packages', 'engine', 'src'), { recursive: true });
    await writeFile(join(root, 'packages', 'engine', 'AGENTS.md'), '# Engine AGENTS\n', 'utf8');

    const chain = await discoverHierarchicalAgentsMd(root, 'packages/engine/src');
    assert.deepEqual(
      chain.map(e => e.relativePath),
      ['AGENTS.md', 'packages/engine/AGENTS.md'],
    );
    await assert.rejects(() => discoverHierarchicalAgentsMd(root, '../outside'), /TARGET_DIR_OUTSIDE_WORKSPACE/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Global user skills, bundled resources, strict traversal protection, and harness.skill.resource capability', async () => {
  const root = await createTempDir('skills-ws');
  const userSkillsDir = await createTempDir('skills-user');
  const outsideFile = join(tmpdir(), `outside-secret-${randomUUID().slice(0, 8)}.txt`);

  try {
    await writeFile(outsideFile, 'HOST_SECRET_CONTENT', 'utf8');

    // Workspace skill with bundled resources
    const wsSkillDir = join(root, '.harness', 'skills', 'deploy-helper');
    await mkdir(join(wsSkillDir, 'scripts'), { recursive: true });
    await mkdir(join(wsSkillDir, 'references'), { recursive: true });
    await mkdir(join(wsSkillDir, 'assets'), { recursive: true });
    await writeFile(
      join(wsSkillDir, 'SKILL.md'),
      '---\nname: deploy-helper\ndescription: Helps deploy safely\n---\n# Deploy Helper\n',
      'utf8',
    );
    await writeFile(join(wsSkillDir, 'scripts', 'check.sh'), '#!/usr/bin/env bash\necho ok\n', 'utf8');
    await writeFile(join(wsSkillDir, 'references', 'checklist.md'), '# Checklist\n- Verify tests\n', 'utf8');
    await writeFile(join(wsSkillDir, 'assets', 'template.json'), '{"ok":true}\n', 'utf8');
    // Symlink inside skill pointing outside skillDir must be rejected
    let createdEscapeLink = false;
    try {
      await symlink(outsideFile, join(wsSkillDir, 'references', 'escape-link.txt'));
      createdEscapeLink = true;
    } catch (err) {
      if (process.platform !== 'win32') throw err;
    }

    // User-global skill
    const userSkillDir = join(userSkillsDir, 'personal-notes');
    await mkdir(join(userSkillDir, 'references'), { recursive: true });
    await writeFile(
      join(userSkillDir, 'SKILL.md'),
      '---\nname: personal-notes\ndescription: Global user skill\n---\n# Notes\n',
      'utf8',
    );
    await writeFile(join(userSkillDir, 'references', 'style.md'), 'Keep it concise.\n', 'utf8');

    const allSkills = await listAllSkillsWithScope(root, userSkillsDir);
    const wsSkill = allSkills.find(s => s.name === 'deploy-helper');
    const userSkill = allSkills.find(s => s.name === 'personal-notes');

    assert.ok(wsSkill);
    assert.equal(wsSkill.scope, 'workspace');
    assert.deepEqual(wsSkill.resources, ['assets/template.json', 'references/checklist.md', 'scripts/check.sh']);

    assert.ok(userSkill);
    assert.equal(userSkill.scope, 'user');
    assert.deepEqual(userSkill.resources, ['references/style.md']);

    // Valid resource read
    const res = await readSkillResource(wsSkillDir, 'references/checklist.md');
    assert.match(res.content, /Verify tests/);

    // Strict traversal rejections
    await assert.rejects(() => readSkillResource(wsSkillDir, '../secret.txt'), /SKILL_RESOURCE_PATH_TRAVERSAL/);
    await assert.rejects(() => readSkillResource(wsSkillDir, 'references/../../etc/passwd'), /SKILL_RESOURCE_PATH_TRAVERSAL/);
    await assert.rejects(() => readSkillResource(wsSkillDir, '/etc/passwd'), /SKILL_RESOURCE_PATH_TRAVERSAL/);
    if (createdEscapeLink) {
      await assert.rejects(() => readSkillResource(wsSkillDir, 'references/escape-link.txt'), /SKILL_RESOURCE_PATH_TRAVERSAL/);
    }
    await assert.rejects(() => readSkillResource(wsSkillDir, 'references/bad\0name'), /SKILL_RESOURCE_PATH_TRAVERSAL/);

    // Grantbound capability registration & execution
    const cup = denyByDefault();
    const cap = registerSkillResourceCapability(cup, root, userSkillsDir);
    assert.equal(cap.id, 'harness.skill.resource');
    assert.equal(cap.risk, 'low');

    const coder = subject('agent:coder', { role: 'coder' }, true);
    allowCapabilitiesFor(cup, coder.id, [cap.id]);

    const execRes = await cup.executeWithResult({
      subject: coder,
      capability: 'harness.skill.resource',
      input: { skill: 'personal-notes', resource: 'references/style.md' },
      purpose: 'test',
      context: { channel: 'test' },
    });
    assert.equal(execRes.receipt.status, 'succeeded');
    const payload = execRes.result as { skill: string; scope: string; content: string };
    assert.equal(payload.skill, 'personal-notes');
    assert.equal(payload.scope, 'user');
    assert.match(payload.content, /Keep it concise/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(userSkillsDir, { recursive: true, force: true });
    await rm(outsideFile, { force: true });
  }
});

// ===========================================================================
// 4. Agent Client Protocol (ACP) JSON-RPC 2.0 Stdio Server
// ===========================================================================

test('AcpServer: newline-delimited JSON-RPC 2.0 initialize, session/new, session/prompt + updates, set_mode, set_model, cancel, errors', async () => {
  const input = new PassThrough();
  const output = new PassThrough();

  const receivedMessages: Array<Record<string, unknown>> = [];
  const waiters: Array<() => void> = [];
  let outBuf = '';
  output.on('data', (chunk: Buffer) => {
    outBuf += chunk.toString('utf8');
    let nl: number;
    while ((nl = outBuf.indexOf('\n')) !== -1) {
      const line = outBuf.slice(0, nl).trim();
      outBuf = outBuf.slice(nl + 1);
      if (!line) continue;
      receivedMessages.push(JSON.parse(line) as Record<string, unknown>);
      while (waiters.length > 0) waiters.shift()!();
    }
  });

  const waitForCount = async (count: number): Promise<void> => {
    while (receivedMessages.length < count) {
      await new Promise<void>(r => waiters.push(r));
    }
  };

  let cancelledSession = '';
  let activeMode = 'ask';
  let activeModel = 'gpt-6.2-sol';
  let holdPromptResolve: (() => void) | undefined;

  const backend: AcpBackend = {
    async newSession(params) {
      return {
        sessionId: 'sess-acp-1',
        modes: {
          currentModeId: params.mode ?? activeMode,
          availableModes: [
            { id: 'ask', name: 'Ask' },
            { id: 'autonomous', name: 'Autonomous' },
          ],
        },
        models: {
          currentModelId: params.model ?? activeModel,
          availableModels: [{ modelId: 'gpt-6.2-sol', name: 'GPT 6.2 Sol' }],
        },
      };
    },
    async prompt(params, ctx) {
      const firstText = Array.isArray(params.prompt) ? String(params.prompt[0]?.text ?? '') : String(params.prompt);
      if (firstText === 'HANG') {
        await new Promise<void>(resolve => {
          holdPromptResolve = resolve;
          ctx.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return { stopReason: ctx.signal.aborted ? 'cancelled' : 'end_turn' };
      }
      const update: AcpSessionUpdate = {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `Echo: ${firstText}` },
      };
      ctx.emitUpdate(update);
      return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } };
    },
    async cancel(params) {
      cancelledSession = params.sessionId;
    },
    async setMode(params) {
      activeMode = params.modeId;
      return { modeId: activeMode };
    },
    async setModel(params) {
      activeModel = params.modelId;
      return { modelId: activeModel };
    },
  };

  const server = new AcpServer({ backend, input, output, agentName: 'grantbound', agentVersion: '1.4.0' });
  server.start();

  try {
    // 1. initialize (sent in two split chunks)
    const initLine = `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })}\n`;
    input.write(initLine.slice(0, 15));
    input.write(initLine.slice(15));
    await waitForCount(1);
    const initResp = receivedMessages[0]!;
    assert.equal(initResp.id, 1);
    assert.equal((initResp.result as { protocolVersion: number }).protocolVersion, ACP_PROTOCOL_VERSION);
    assert.equal((initResp.result as { agentInfo: { name: string } }).agentInfo.name, 'grantbound');

    // 2. session/new
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp' } })}\n`);
    await waitForCount(2);
    assert.equal((receivedMessages[1]?.result as { sessionId: string }).sessionId, 'sess-acp-1');

    // 3. session/prompt -> emits session/update notification THEN response
    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: { sessionId: 'sess-acp-1', prompt: [{ type: 'text', text: 'Hello ACP' }] },
      })}\n`,
    );
    await waitForCount(4);
    const notif = receivedMessages[2]!;
    assert.equal(notif.method, 'session/update');
    assert.equal((notif.params as { sessionId: string }).sessionId, 'sess-acp-1');
    assert.equal(
      (notif.params as { update: { content: { text: string } } }).update.content.text,
      'Echo: Hello ACP',
    );
    const promptResp = receivedMessages[3]!;
    assert.equal(promptResp.id, 3);
    assert.equal((promptResp.result as { stopReason: string }).stopReason, 'end_turn');

    // 4. session/set_mode + session/set_model
    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'session/set_mode', params: { sessionId: 'sess-acp-1', modeId: 'autonomous' } })}\n`
      + `${JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'session/set_model', params: { sessionId: 'sess-acp-1', modelId: 'claude-opus-5-5' } })}\n`,
    );
    await waitForCount(7); // mode notification + id 4 response + id 5 response
    assert.equal(activeMode, 'autonomous');
    assert.equal(activeModel, 'claude-opus-5-5');
    assert.ok(receivedMessages.some(m => m.method === 'session/update' && (m.params as { update?: { currentModeId?: string } }).update?.currentModeId === 'autonomous'));

    // 5. session/cancel aborts an in-flight prompt
    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'session/prompt',
        params: { sessionId: 'sess-acp-1', prompt: [{ type: 'text', text: 'HANG' }] },
      })}\n`,
    );
    // Give prompt handler a tick to register its AbortController
    await new Promise(r => setTimeout(r, 20));
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'sess-acp-1' } })}\n`);
    await waitForCount(8);
    const cancelPromptResp = receivedMessages.find(m => m.id === 6);
    assert.ok(cancelPromptResp);
    assert.equal((cancelPromptResp.result as { stopReason: string }).stopReason, 'cancelled');
    assert.equal(cancelledSession, 'sess-acp-1');

    // 6. Error handling: parse error + unknown method
    input.write('{invalid json\n');
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'unknown/method' })}\n`);
    await waitForCount(10);
    assert.ok(receivedMessages.some(m => (m.error as { code?: number } | undefined)?.code === -32700));
    const unknownResp = receivedMessages.find(m => m.id === 7);
    assert.equal((unknownResp?.error as { code?: number } | undefined)?.code, -32601);
  } finally {
    holdPromptResolve?.();
    server.stop();
  }
});
