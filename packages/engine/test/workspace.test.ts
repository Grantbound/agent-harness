import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Workspace } from '../src/workspace.js';

async function tempWorkspace(): Promise<Workspace> {
  const root = join(tmpdir(), `harness-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  return new Workspace(root);
}

test('rejects paths outside the workspace', async () => {
  const ws = await tempWorkspace();
  assert.throws(() => ws.resolvePath('../secret'), /PATH_OUTSIDE_WORKSPACE/);
});

test('reads and writes inside the workspace', async () => {
  const ws = await tempWorkspace();
  await ws.writeText('src/a.ts', 'export const x = 1;\n');
  const text = await ws.readText('src/a.ts');
  assert.equal(text, 'export const x = 1;\n');
});

test('edit replaces a unique string', async () => {
  const ws = await tempWorkspace();
  await ws.writeText('n.txt', 'hello world');
  const result = await ws.editText('n.txt', 'world', 'agent');
  assert.equal(result.replacements, 1);
  assert.equal(await ws.readText('n.txt'), 'hello agent');
});

test('edit fails when the old string is missing', async () => {
  const ws = await tempWorkspace();
  await writeFile(join(ws.root, 'n.txt'), 'hello', 'utf8');
  await assert.rejects(ws.editText('n.txt', 'missing', 'x'), /OLD_STRING_NOT_FOUND/);
});

test('editTextBatch applies multiple hunks atomically and rolls back on failure', async () => {
  const ws = await tempWorkspace();
  await ws.writeText('batch.txt', 'alpha = 1\nbeta = 2\ngamma = 3\n');
  const ok = await ws.editTextBatch('batch.txt', [
    { oldString: 'alpha = 1', newString: 'alpha = 10' },
    { oldString: 'gamma = 3', newString: 'gamma = 30' },
  ]);
  assert.equal(ok.replacements, 2);
  assert.equal(await ws.readText('batch.txt'), 'alpha = 10\nbeta = 2\ngamma = 30\n');

  // If the second hunk fails, the first hunk must not be persisted to disk
  await assert.rejects(
    ws.editTextBatch('batch.txt', [
      { oldString: 'alpha = 10', newString: 'alpha = 999' },
      { oldString: 'nonexistent', newString: 'boom' },
    ]),
    /OLD_STRING_NOT_FOUND/,
  );
  assert.equal(await ws.readText('batch.txt'), 'alpha = 10\nbeta = 2\ngamma = 30\n');
});

