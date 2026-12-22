import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatBashObservation, globWorkspace, runBash } from '../src/fs-tools.js';
import { Workspace } from '../src/workspace.js';

async function tempWorkspace(): Promise<Workspace> {
  const root = join(tmpdir(), `harness-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  return new Workspace(root);
}

test('glob *.md is non-recursive; **/*.md matches nested files', async () => {
  const ws = await tempWorkspace();
  await ws.writeText('root.md', 'a');
  await ws.writeText('docs/nested.md', 'b');
  await ws.writeText('docs/skip.txt', 'c');
  const rootOnly = await globWorkspace(ws, '*.md');
  assert.deepEqual(rootOnly.sort(), ['root.md']);
  const recursive = await globWorkspace(ws, '**/*.md');
  assert.deepEqual(recursive.sort(), ['docs/nested.md', 'root.md']);
  const oneDir = await globWorkspace(ws, 'docs/*.md');
  assert.deepEqual(oneDir, ['docs/nested.md']);
});

test('runBash timeout returns structured BASH_TIMEOUT instead of throwing', async () => {
  const ws = await tempWorkspace();
  const result = await runBash(ws, 'sleep 2', 80);
  assert.equal(result.timedOut, true);
  assert.equal(result.reason, 'BASH_TIMEOUT');
  assert.equal(result.exitCode, 124);
  assert.equal(result.timeoutMs, 80);
});

test('formatBashObservation compacts verbose passing TAP output while preserving full failing output', async () => {
  const ws = await tempWorkspace();
  const tapLines = ['TAP version 13'];
  for (let i = 1; i <= 90; i++) {
    tapLines.push(`ok ${i} - test case number ${i} with descriptive label`);
  }
  tapLines.push('1..90', '# tests 90', '# pass 90', '# fail 0');
  const verboseTap = tapLines.join('\n');

  const compact = await formatBashObservation(
    ws,
    { stdout: verboseTap, stderr: '', exitCode: 0, timedOut: false, signal: null, timeoutMs: 30_000 },
    'bash-pass-test',
  );
  assert.match(compact, /verbose passing test lines compacted/);
  assert.match(compact, /# pass 90/);
  assert.ok(compact.length < verboseTap.length / 2);

  // Non-zero exit code must NOT compact failing test details
  const failed = await formatBashObservation(
    ws,
    { stdout: `${verboseTap}\nnot ok 91 - failing assertion details`, stderr: '', exitCode: 1, timedOut: false, signal: null, timeoutMs: 30_000 },
    'bash-fail-test',
  );
  assert.equal(failed.includes('verbose passing test lines compacted'), false);
  assert.match(failed, /not ok 91 - failing assertion details/);
});

