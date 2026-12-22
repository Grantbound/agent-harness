import { access, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { parseHarnessArgv, runCli } from '../src/cli.js';
import { Workspace } from '../src/workspace.js';

let suiteCfgDir = '';
let suitePrevCfgDir: string | undefined;

before(async () => {
  suiteCfgDir = join(tmpdir(), `harness-cli-cfg-${randomUUID()}`);
  await mkdir(suiteCfgDir, { recursive: true });
  suitePrevCfgDir = process.env.GRANTBOUND_CONFIG_DIR;
  process.env.GRANTBOUND_CONFIG_DIR = suiteCfgDir;
});

after(async () => {
  if (suitePrevCfgDir === undefined) delete process.env.GRANTBOUND_CONFIG_DIR;
  else process.env.GRANTBOUND_CONFIG_DIR = suitePrevCfgDir;
  if (suiteCfgDir) await rm(suiteCfgDir, { recursive: true, force: true });
});

test('tools lists Grantbound capabilities without a model key', async () => {
  const root = join(tmpdir(), `harness-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  let out = '';
  const code = await runCli(['tools', '--workspace', root], text => { out += text; });
  assert.equal(code, 0);
  assert.match(out, /workspace.read/);
  assert.match(out, /workspace.bash/);
  assert.match(out, /harness.subagent.run/);
});

test('init creates harness files including grantbound.db', async () => {
  const root = join(tmpdir(), `harness-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  const code = await runCli(['init', '--workspace', root], () => undefined);
  assert.equal(code, 0);
  const ws = new Workspace(root);
  const progress = await ws.readText('.harness/progress.md');
  assert.match(progress, /Progress/);
  await access(ws.join('.harness/grantbound.db'));
  assert.match(progress, /grantbound\.db/);
});

test('run without a key exits 1', async () => {
  const root = join(tmpdir(), `harness-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  const prev = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  let out = '';
  const code = await runCli(['run', '--workspace', root, 'do a thing'], text => { out += text; });
  if (prev !== undefined) process.env.OPENAI_API_KEY = prev;
  assert.equal(code, 1);
  assert.match(out, /API key/);
});

test('parseHarnessArgv accepts provider flags', () => {
  const options = parseHarnessArgv([
    'run',
    '--base-url',
    'https://openrouter.ai/api/v1',
    '--api-key',
    'or-key',
    '--model',
    'anthropic/claude-sonnet-4',
    'fix tests',
  ]);
  assert.equal(options.command, 'run');
  assert.equal(options.baseUrl, 'https://openrouter.ai/api/v1');
  assert.equal(options.apiKey, 'or-key');
  assert.equal(options.model, 'anthropic/claude-sonnet-4');
  assert.equal(options.prompt, 'fix tests');
});

test('unknown first-token command prints usage and does not require an API key', async () => {
  const prev = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  let out = '';
  const code = await runCli(['autoresearch'], text => { out += text; });
  if (prev !== undefined) process.env.OPENAI_API_KEY = prev;
  assert.equal(code, 1);
  assert.match(out, /Unknown command: autoresearch/);
  assert.match(out, /Usage:/);
  assert.doesNotMatch(out, /API key is required/);
});

test('help documents custom base url', async () => {
  let out = '';
  const code = await runCli(['--help'], text => { out += text; });
  assert.equal(code, 0);
  assert.match(out, /--base-url/);
  assert.match(out, /openrouter\.ai/);
});
