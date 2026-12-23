import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { subject } from '@grantbound/core';
import {
  computeLineDiff,
  createWorktree,
  getGitDiffStructured,
  getGitStatusDetailed,
  GIT_WORKTREE_CAPABILITIES,
  gitCheckoutBranch,
  gitCommit,
  gitCreatePr,
  gitDiscardFiles,
  gitListBranches,
  gitPush,
  gitStageFiles,
  gitStageHunk,
  gitUnstageFiles,
  listWorktrees,
  mergeWorktree,
  parseUnifiedDiff,
  registerGitWorktreeCapabilities,
  removeWorktree,
} from '../src/git-worktrees.js';
import { createHarnessCup } from '../src/host.js';
import { Workspace } from '../src/workspace.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  });
}

async function createTempGitRepo(prefix = 'gb-git-wt-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const canon = await realpath(dir);
  git(canon, ['init', '-b', 'main']);
  git(canon, ['config', 'user.name', 'Test User']);
  git(canon, ['config', 'user.email', 'test@example.com']);
  git(canon, ['config', 'core.autocrlf', 'false']);
  await writeFile(join(canon, 'README.md'), '# Test Repo\nline 2\nline 3\n', 'utf8');
  git(canon, ['add', 'README.md']);
  git(canon, ['commit', '-m', 'initial commit']);
  return canon;
}

// ---------------------------------------------------------------------------
// 1. LCS / Myers Line Diff & Unified Diff Parser
// ---------------------------------------------------------------------------

test('computeLineDiff handles identical, empty-to-new, new-to-empty, and multi-hunk edits', () => {
  assert.deepEqual(computeLineDiff('a\nb\n', 'a\nb\n'), []);
  assert.deepEqual(computeLineDiff('', ''), []);

  // Empty -> new file
  const added = computeLineDiff('', 'alpha\nbeta\n', { path: 'new.txt' });
  assert.equal(added.length, 1);
  assert.equal(added[0]!.oldStart, 0);
  assert.equal(added[0]!.oldLines, 0);
  assert.equal(added[0]!.newStart, 1);
  assert.equal(added[0]!.newLines, 2);
  assert.equal(added[0]!.header, '@@ -0,0 +1,2 @@');
  assert.deepEqual(
    added[0]!.lines.map(l => [l.kind, l.content, l.oldLineNumber, l.newLineNumber]),
    [
      ['add', 'alpha', null, 1],
      ['add', 'beta', null, 2],
    ],
  );
  assert.match(added[0]!.patch, /^--- \/dev\/null\n\+\+\+ b\/new\.txt\n@@ -0,0 \+1,2 @@\n\+alpha\n\+beta\n$/);

  // Content -> empty
  const deleted = computeLineDiff('one\ntwo\n', '');
  assert.equal(deleted.length, 1);
  assert.equal(deleted[0]!.oldStart, 1);
  assert.equal(deleted[0]!.oldLines, 2);
  assert.equal(deleted[0]!.newStart, 0);
  assert.equal(deleted[0]!.newLines, 0);
  assert.equal(deleted[0]!.header, '@@ -1,2 +0,0 @@');

  // Disjoint multi-hunk edit
  const oldLines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
  const newLines = [...oldLines];
  newLines[1] = 'line 2 MODIFIED';
  newLines[17] = 'line 18 MODIFIED';
  newLines.splice(18, 0, 'line 18.5 INSERTED');

  const hunks = computeLineDiff(oldLines.join('\n') + '\n', newLines.join('\n') + '\n', {
    contextLines: 2,
  });
  assert.equal(hunks.length, 2);

  assert.equal(hunks[0]!.oldStart, 1);
  assert.equal(hunks[0]!.oldLines, 4);
  assert.equal(hunks[0]!.newStart, 1);
  assert.equal(hunks[0]!.newLines, 4);
  assert.ok(hunks[0]!.lines.some(l => l.kind === 'del' && l.content === 'line 2' && l.oldLineNumber === 2));
  assert.ok(hunks[0]!.lines.some(l => l.kind === 'add' && l.content === 'line 2 MODIFIED' && l.newLineNumber === 2));

  assert.equal(hunks[1]!.oldStart, 16);
  assert.equal(hunks[1]!.oldLines, 5);
  assert.equal(hunks[1]!.newStart, 16);
  assert.equal(hunks[1]!.newLines, 6);
  assert.ok(hunks[1]!.lines.some(l => l.kind === 'add' && l.content === 'line 18.5 INSERTED' && l.newLineNumber === 19));
});

test('parseUnifiedDiff parses modified, added, deleted, renamed, binary, and no-newline diffs', () => {
  const raw = [
    'diff --git a/src/app.ts b/src/app.ts',
    'index 1111111..2222222 100644',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -1 +1,2 @@',
    '-const x = 1;',
    '+const x = 2;',
    '+export { x };',
    '\\ No newline at end of file',
    'diff --git a/old-name.txt b/new-name.txt',
    'similarity index 90%',
    'rename from old-name.txt',
    'rename to new-name.txt',
    '--- a/old-name.txt',
    '+++ b/new-name.txt',
    '@@ -1,2 +1,2 @@',
    ' keep',
    '-old',
    '+new',
    'diff --git a/assets/logo.png b/assets/logo.png',
    'new file mode 100644',
    'Binary files /dev/null and b/assets/logo.png differ',
    'diff --git a/removed.txt b/removed.txt',
    'deleted file mode 100644',
    '--- a/removed.txt',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-bye',
    '-world',
    '',
  ].join('\n');

  const files = parseUnifiedDiff(raw);
  assert.equal(files.length, 4);

  assert.equal(files[0]!.path, 'src/app.ts');
  assert.equal(files[0]!.status, 'modified');
  assert.equal(files[0]!.binary, false);
  assert.equal(files[0]!.additions, 2);
  assert.equal(files[0]!.deletions, 1);
  assert.equal(files[0]!.hunks.length, 1);
  assert.equal(files[0]!.hunks[0]!.oldStart, 1);
  assert.equal(files[0]!.hunks[0]!.oldLines, 1);
  assert.equal(files[0]!.hunks[0]!.newStart, 1);
  assert.equal(files[0]!.hunks[0]!.newLines, 2);
  assert.match(files[0]!.hunks[0]!.patch, /No newline at end of file/);

  assert.equal(files[1]!.path, 'new-name.txt');
  assert.equal(files[1]!.oldPath, 'old-name.txt');
  assert.equal(files[1]!.status, 'renamed');
  assert.equal(files[1]!.additions, 1);
  assert.equal(files[1]!.deletions, 1);

  assert.equal(files[2]!.path, 'assets/logo.png');
  assert.equal(files[2]!.status, 'added');
  assert.equal(files[2]!.binary, true);
  assert.equal(files[2]!.hunks.length, 0);

  assert.equal(files[3]!.path, 'removed.txt');
  assert.equal(files[3]!.status, 'deleted');
  assert.equal(files[3]!.deletions, 2);
});

// ---------------------------------------------------------------------------
// 2. Detailed Status & Structured Diffs
// ---------------------------------------------------------------------------

test('getGitStatusDetailed and getGitDiffStructured cover upstream/ahead/behind and all 4 scopes', async () => {
  const repo = await createTempGitRepo();
  const bare = await mkdtemp(join(tmpdir(), 'gb-git-bare-'));
  try {
    git(bare, ['init', '--bare']);
    git(repo, ['remote', 'add', 'origin', bare]);
    await gitPush(repo, 'origin', 'main', { setUpstream: true });

    // Create a feature branch with a commit
    await gitCheckoutBranch(repo, 'feat/structured', true);
    await writeFile(join(repo, 'feature.ts'), 'export const a = 1;\nexport const b = 2;\n', 'utf8');
    await gitStageFiles(repo, ['feature.ts']);
    const featCommit = await gitCommit(repo, 'add feature.ts');

    // Stage one edit, leave one unstaged edit, one untracked file, and a hidden .harness file
    await writeFile(join(repo, 'feature.ts'), 'export const a = 10;\nexport const b = 2;\n', 'utf8');
    await gitStageFiles(repo, ['feature.ts']);
    await writeFile(join(repo, 'README.md'), '# Test Repo\nline 2 edited\nline 3\n', 'utf8');
    await writeFile(join(repo, 'untracked.txt'), 'hello\nworld\n', 'utf8');
    await mkdir(join(repo, '.harness'), { recursive: true });
    await writeFile(join(repo, '.harness', 'grantbound.db'), 'sqlite-mock', 'utf8');

    const status = await getGitStatusDetailed(repo);
    assert.equal(status.branch, 'feat/structured');
    assert.equal(status.clean, false);
    assert.equal(status.staged.length, 1);
    assert.equal(status.staged[0]!.path, 'feature.ts');
    assert.equal(status.unstaged.length, 1);
    assert.equal(status.unstaged[0]!.path, 'README.md');
    assert.equal(status.untracked.length, 1);
    assert.equal(status.untracked[0]!.path, 'untracked.txt');
    // .harness must not leak into status
    assert.ok(!status.files.some(f => f.path.startsWith('.harness')));

    // Staged scope
    const stagedDiff = await getGitDiffStructured(repo, { scope: 'staged' });
    assert.equal(stagedDiff.length, 1);
    assert.equal(stagedDiff[0]!.path, 'feature.ts');
    assert.equal(stagedDiff[0]!.additions, 1);
    assert.equal(stagedDiff[0]!.deletions, 1);

    // Uncommitted scope with includeUntracked
    const uncommittedDiff = await getGitDiffStructured(repo, {
      scope: 'uncommitted',
      includeUntracked: true,
    });
    const paths = uncommittedDiff.map(d => d.path).sort();
    assert.deepEqual(paths, ['README.md', 'feature.ts', 'untracked.txt']);

    // Commit scope
    const commitDiff = await getGitDiffStructured(repo, {
      scope: 'commit',
      baseRef: featCommit.hash,
    });
    assert.equal(commitDiff.length, 1);
    assert.equal(commitDiff[0]!.path, 'feature.ts');
    assert.equal(commitDiff[0]!.status, 'added');
    assert.equal(commitDiff[0]!.additions, 2);

    // Branch scope against main
    const branchDiff = await getGitDiffStructured(repo, {
      scope: 'branch',
      baseRef: 'main',
    });
    assert.equal(branchDiff.length, 1);
    assert.equal(branchDiff[0]!.path, 'feature.ts');

    // Verify upstream / ahead count on main
    await gitDiscardFiles(repo, ['README.md', 'untracked.txt']);
    await gitUnstageFiles(repo, ['feature.ts']);
    await gitDiscardFiles(repo, ['feature.ts']);
    await gitCheckoutBranch(repo, 'main');
    await writeFile(join(repo, 'ahead.txt'), 'one commit ahead\n', 'utf8');
    await gitStageFiles(repo, ['ahead.txt']);
    await gitCommit(repo, 'ahead commit');
    const mainStatus = await getGitStatusDetailed(repo);
    assert.equal(mainStatus.upstream, 'origin/main');
    assert.equal(mainStatus.ahead, 1);
    assert.equal(mainStatus.behind, 0);
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(bare, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Worktrees: create, list, .worktreeinclude, merge, squash, conflicts, remove
// ---------------------------------------------------------------------------

test('worktree lifecycle: create with .worktreeinclude safety, list, merge, squash-merge, conflicts, remove', async () => {
  const repo = await createTempGitRepo();
  const outsideFile = join(tmpdir(), `gb-outside-${Date.now()}.txt`);
  await writeFile(outsideFile, 'SECRET_OUTSIDE', 'utf8');

  try {
    // Configure .gitignore and .worktreeinclude (including malicious patterns that must be ignored)
    await writeFile(join(repo, '.gitignore'), '.env.local\nconfig/local.json\n.harness/\n', 'utf8');
    await writeFile(
      join(repo, '.worktreeinclude'),
      [
        '# Local developer env files',
        '.env.local',
        'config/*.json',
        '../escape.txt',
        '/etc/passwd',
        '.harness/grantbound.db',
        'evil-link.txt',
      ].join('\n') + '\n',
      'utf8',
    );
    await writeFile(join(repo, '.env.local'), 'PORT=4321\n', 'utf8');
    await mkdir(join(repo, 'config'), { recursive: true });
    await writeFile(join(repo, 'config', 'local.json'), '{"mode":"dev"}\n', 'utf8');
    await mkdir(join(repo, '.harness'), { recursive: true });
    await writeFile(join(repo, '.harness', 'grantbound.db'), 'do-not-copy', 'utf8');
    let createdEvilLink = false;
    try {
      await symlink(outsideFile, join(repo, 'evil-link.txt'));
      createdEvilLink = true;
    } catch (err) {
      if (process.platform !== 'win32') throw err;
    }
    git(repo, ['add', '.gitignore', '.worktreeinclude']);
    git(repo, ['commit', '-m', 'add gitignore and worktreeinclude']);

    // 1. Create worktree under .harness/worktrees/feature-a
    const wtA = await createWorktree(repo, { name: 'feature-a', branch: 'feat/alpha' });
    assert.equal(wtA.created, true);
    assert.equal(wtA.branch, 'feat/alpha');
    assert.ok(wtA.path.includes(join('.harness', 'worktrees', 'feature-a')));
    assert.deepEqual(wtA.copiedIncludes.sort(), ['.env.local', 'config/local.json']);

    // Verify safe files copied and unsafe files NOT copied
    assert.equal(await readFile(join(wtA.path, '.env.local'), 'utf8'), 'PORT=4321\n');
    assert.equal(await readFile(join(wtA.path, 'config', 'local.json'), 'utf8'), '{"mode":"dev"}\n');
    if (createdEvilLink) {
      await assert.rejects(readFile(join(wtA.path, 'evil-link.txt'), 'utf8'));
    }
    await assert.rejects(readFile(join(wtA.path, '.harness', 'grantbound.db'), 'utf8'));

    // 2. List worktrees
    const list1 = await listWorktrees(repo);
    assert.equal(list1.length, 2);
    assert.equal(list1[0]!.isMain, true);
    assert.equal(list1[1]!.branch, 'feat/alpha');
    assert.equal(list1[1]!.path, wtA.path);

    // 3. Commit in worktree A and merge cleanly back into main
    await writeFile(join(wtA.path, 'alpha.txt'), 'alpha feature\n', 'utf8');
    await gitStageFiles(wtA.path, ['alpha.txt']);
    await gitCommit(wtA.path, 'implement alpha');

    const mergeRes = await mergeWorktree(repo, wtA.path, {
      targetBranch: 'main',
      strategy: 'merge',
      noFastForward: true,
      removeAfterMerge: true,
      deleteBranchAfterMerge: true,
    });
    assert.equal(mergeRes.merged, true);
    assert.deepEqual(mergeRes.conflicts, []);
    assert.ok(mergeRes.commitHash);
    assert.equal(await readFile(join(repo, 'alpha.txt'), 'utf8'), 'alpha feature\n');
    assert.equal((await listWorktrees(repo)).length, 1);

    // 4. Squash merge in worktree B
    const wtB = await createWorktree(repo, { name: 'feature-b', branch: 'feat/beta' });
    await writeFile(join(wtB.path, 'beta.txt'), 'step 1\n', 'utf8');
    await gitStageFiles(wtB.path, ['beta.txt']);
    await gitCommit(wtB.path, 'beta 1');
    await writeFile(join(wtB.path, 'beta.txt'), 'step 1\nstep 2\n', 'utf8');
    await gitStageFiles(wtB.path, ['beta.txt']);
    await gitCommit(wtB.path, 'beta 2');

    const squashRes = await mergeWorktree(repo, wtB.path, {
      strategy: 'squash',
      commitMessage: 'feat: squash beta',
    });
    assert.equal(squashRes.merged, true);
    assert.equal(squashRes.strategy, 'squash');
    assert.equal(await readFile(join(repo, 'beta.txt'), 'utf8'), 'step 1\nstep 2\n');
    const lastSubject = git(repo, ['log', '-1', '--format=%s']).trim();
    assert.equal(lastSubject, 'feat: squash beta');

    // Remove worktree B and force-delete branch (since squash doesn't mark ancestor)
    const rmB = await removeWorktree(repo, wtB.path, { deleteBranch: true, forceDeleteBranch: true });
    assert.equal(rmB.removed, true);
    assert.equal(rmB.branchDeleted, 'feat/beta');

    // 5. Merge conflict reporting (no silent destructive reset!)
    const wtC = await createWorktree(repo, { name: 'feature-conflict', branch: 'feat/conflict' });
    await writeFile(join(wtC.path, 'README.md'), '# Conflict from worktree\n', 'utf8');
    await gitStageFiles(wtC.path, ['README.md']);
    await gitCommit(wtC.path, 'edit readme in worktree');

    await writeFile(join(repo, 'README.md'), '# Conflict from main\n', 'utf8');
    await gitStageFiles(repo, ['README.md']);
    await gitCommit(repo, 'edit readme in main');

    const conflictRes = await mergeWorktree(repo, wtC.path, {
      strategy: 'merge',
      abortOnConflict: false,
    });
    assert.equal(conflictRes.merged, false);
    assert.deepEqual(conflictRes.conflicts, ['README.md']);
    assert.equal(conflictRes.commitHash, null);
    // Conflict markers remain intact (no destructive silent reset)
    const conflictedText = await readFile(join(repo, 'README.md'), 'utf8');
    assert.match(conflictedText, /<<<<<<< HEAD/);

    // Abort explicitly and re-test with abortOnConflict: true
    git(repo, ['merge', '--abort']);
    const abortedRes = await mergeWorktree(repo, wtC.path, {
      strategy: 'merge',
      abortOnConflict: true,
    });
    assert.equal(abortedRes.merged, false);
    assert.deepEqual(abortedRes.conflicts, ['README.md']);
    const afterAbort = await getGitStatusDetailed(repo);
    assert.equal(afterAbort.conflicted.length, 0);
    assert.equal(afterAbort.staged.length, 0);
    assert.equal(afterAbort.unstaged.length, 0);

    // 6. Safety checks: refuse removing main worktree or unregistered dir
    await assert.rejects(removeWorktree(repo, repo), /CANNOT_REMOVE_MAIN_WORKTREE/);
    await assert.rejects(removeWorktree(repo, join(repo, 'config')), /WORKTREE_NOT_FOUND/);

    // Dirty target worktree refusal
    await writeFile(join(repo, 'README.md'), 'dirty uncommitted edit\n', 'utf8');
    await assert.rejects(mergeWorktree(repo, wtC.path), /TARGET_WORKTREE_DIRTY/);
    await gitDiscardFiles(repo, ['README.md']);

    await removeWorktree(repo, wtC.path, { deleteBranch: true, forceDeleteBranch: true });

    // 7. Sibling worktree location
    const wtSibling = await createWorktree(repo, {
      name: 'sibling-demo',
      branch: 'feat/sibling',
      location: 'sibling',
    });
    assert.ok(wtSibling.path.includes('-worktrees'));
    assert.equal(wtSibling.branch, 'feat/sibling');
    await removeWorktree(repo, wtSibling.path, { deleteBranch: true });
    await rm(join(repo, '..', `${repo.split('/').pop()}-worktrees`), { recursive: true, force: true });
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(outsideFile, { force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Git Write Helpers: Hunk Staging, Amend, Branches, PR, Security Guards
// ---------------------------------------------------------------------------

test('gitStageHunk stages only the selected hunk, gitCommit supports amend, and path/ref guards block attacks', async () => {
  const repo = await createTempGitRepo();
  try {
    // Prepare a 20-line file and commit
    const baseLines = Array.from({ length: 20 }, (_, i) => `row ${i + 1}`);
    await writeFile(join(repo, 'multi.txt'), baseLines.join('\n') + '\n', 'utf8');
    await gitStageFiles(repo, ['multi.txt']);
    await gitCommit(repo, 'add multi.txt');

    // Modify two distant lines to produce 2 hunks
    const edited = [...baseLines];
    edited[1] = 'row 2 CHANGED';
    edited[18] = 'row 19 CHANGED';
    await writeFile(join(repo, 'multi.txt'), edited.join('\n') + '\n', 'utf8');

    const diff = await getGitDiffStructured(repo, { scope: 'uncommitted', path: 'multi.txt' });
    assert.equal(diff.length, 1);
    assert.equal(diff[0]!.hunks.length, 2);

    // Stage ONLY hunk 1
    const stageHunkRes = await gitStageHunk(repo, diff[0]!.hunks[0]!.patch);
    assert.equal(stageHunkRes.applied, true);
    assert.deepEqual(stageHunkRes.paths, ['multi.txt']);

    const stagedOnly = await getGitDiffStructured(repo, { scope: 'staged', path: 'multi.txt' });
    assert.equal(stagedOnly.length, 1);
    assert.equal(stagedOnly[0]!.hunks.length, 1);
    assert.ok(stagedOnly[0]!.hunks[0]!.lines.some(l => l.kind === 'add' && l.content === 'row 2 CHANGED'));
    assert.ok(!stagedOnly[0]!.hunks[0]!.lines.some(l => l.content === 'row 19 CHANGED'));

    // Commit staged hunk, then amend commit message
    const c1 = await gitCommit(repo, 'stage hunk 1');
    assert.equal(c1.subject, 'stage hunk 1');
    assert.equal(c1.amended, false);

    const c2 = await gitCommit(repo, 'stage hunk 1 (amended)', { amend: true });
    assert.equal(c2.subject, 'stage hunk 1 (amended)');
    assert.equal(c2.amended, true);
    assert.notEqual(c2.hash, c1.hash);

    // Branch listing and switching
    await gitCheckoutBranch(repo, 'topic/demo', true);
    const branches = await gitListBranches(repo);
    assert.ok(branches.some(b => b.name === 'topic/demo' && b.current));
    assert.ok(branches.some(b => b.name === 'main' && !b.current));
    await gitCheckoutBranch(repo, 'main');

    // Security checks: block .harness/grantbound.db, traversal, symlinks, flag injection
    await mkdir(join(repo, '.harness'), { recursive: true });
    await writeFile(join(repo, '.harness', 'grantbound.db'), 'db-bytes', 'utf8');
    let createdSneakyLink = false;
    try {
      await symlink(join(repo, '.harness', 'grantbound.db'), join(repo, 'sneaky-link.db'));
      createdSneakyLink = true;
    } catch (err) {
      if (process.platform !== 'win32') throw err;
    }

    await assert.rejects(gitStageFiles(repo, ['.harness/grantbound.db']), /HARNESS_INTERNAL_PATH_DENIED/);
    if (createdSneakyLink) {
      await assert.rejects(gitStageFiles(repo, ['sneaky-link.db']), /HARNESS_INTERNAL_PATH_DENIED/);
    }
    await assert.rejects(gitStageFiles(repo, ['../escape.txt']), /GIT_PATH_OUTSIDE_REPO/);
    await assert.rejects(gitDiscardFiles(repo, ['.harness/grantbound.db']), /HARNESS_INTERNAL_PATH_DENIED/);
    await assert.rejects(
      gitStageHunk(repo, '--- a/.harness/grantbound.db\n+++ b/.harness/grantbound.db\n@@ -1 +1 @@\n-a\n+b\n'),
      /HARNESS_INTERNAL_PATH_DENIED/,
    );
    await assert.rejects(gitCheckoutBranch(repo, '--help', true), /INVALID_GIT_BRANCH/);
    await assert.rejects(gitPush(repo, '--upload-pack=sh', 'main'), /INVALID_GIT_REMOTE/);

    // gitCreatePr: missing binary reports clear error; mock gh script parses URL & PR number
    await assert.rejects(
      gitCreatePr(repo, { title: 'Test PR', ghBin: '/nonexistent/gh-binary-xyz' }),
      /GH_CLI_NOT_AVAILABLE/,
    );

    if (process.platform !== 'win32') {
      const mockGh = join(repo, 'mock-gh.sh');
      await writeFile(
        mockGh,
        '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "gh version 2.50.0"; exit 0; fi\necho "https://github.com/Grantbound/agent-harness/pull/42"\n',
        'utf8',
      );
      await chmod(mockGh, 0o755);
      const pr = await gitCreatePr(repo, {
        title: 'Add git worktrees',
        body: 'Automated PR body',
        base: 'main',
        draft: true,
        ghBin: mockGh,
      });
      assert.equal(pr.url, 'https://github.com/Grantbound/agent-harness/pull/42');
      assert.equal(pr.number, 42);
      assert.equal(pr.draft, true);
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Grantbound Capability Registration & Execution
// ---------------------------------------------------------------------------

test('registerGitWorktreeCapabilities registers all 7 capabilities with Grantbound enforcement and external-input guardrails', async () => {
  const repo = await createTempGitRepo();
  try {
    const workspace = new Workspace(repo);
    const { grantbound, coder } = createHarnessCup(workspace, {
      approvalMode: 'autonomous',
      osSandbox: 'off',
    });

    const registered = registerGitWorktreeCapabilities(grantbound, workspace, {
      subjectId: coder.id,
    });
    assert.deepEqual(
      registered.map(c => c.id),
      [...GIT_WORKTREE_CAPABILITIES],
    );

    // Verify expected risk levels
    const byId = new Map(registered.map(c => [c.id, c]));
    assert.equal(byId.get('workspace.git_worktree_list')?.risk, 'low');
    assert.equal(byId.get('workspace.git_worktree_create')?.risk, 'medium');
    assert.equal(byId.get('workspace.git_worktree_remove')?.risk, 'high');
    assert.equal(byId.get('workspace.git_worktree_merge')?.risk, 'high');
    assert.equal(byId.get('workspace.git_stage')?.risk, 'medium');
    assert.equal(byId.get('workspace.git_commit')?.risk, 'medium');
    assert.equal(byId.get('workspace.git_branch')?.risk, 'medium');

    // Deny-by-default for unauthorized subject
    const stranger = subject('agent:untrusted', { role: 'guest' }, true);
    const commitCap = grantbound.getResource('workspace.git_commit');
    assert.ok(commitCap);
    const denied = await grantbound.authorize({
      subject: stranger,
      operation: 'execute',
      resource: commitCap,
      context: { purpose: 'coding' },
    });
    assert.equal(denied.effect, 'deny');

    // Priority-50 external-input guardrail escalates mutating git capabilities when untrusted_external provenance is present
    const mergeCap = grantbound.getResource('workspace.git_worktree_merge');
    assert.ok(mergeCap);
    const tainted = await grantbound.authorize({
      subject: coder,
      operation: 'execute',
      resource: mergeCap,
      context: { purpose: 'coding', provenance: ['untrusted_external'] },
    });
    assert.ok(tainted.obligations.some(o => o.type === 'human_review'));

    const execCtx = { channel: 'test', workspace: workspace.root };

    // Execute end-to-end capabilities via Grantbound
    const list1 = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.git_worktree_list',
      input: {},
      purpose: 'coding',
      context: execCtx,
    });
    assert.equal(list1.receipt.status, 'succeeded');
    assert.equal((list1.result as { count: number }).count, 1);

    const created = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.git_worktree_create',
      input: { name: 'cap-wt', branch: 'feat/cap-test' },
      purpose: 'coding',
      context: execCtx,
    });
    assert.equal(created.receipt.status, 'succeeded');
    const wtPath = (created.result as { path: string }).path;
    assert.ok(wtPath);

    // Stage + commit + branch via capabilities in main repo
    await writeFile(join(repo, 'cap-file.txt'), 'via grantbound\n', 'utf8');
    const staged = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.git_stage',
      input: { action: 'stage', paths: ['cap-file.txt'] },
      purpose: 'coding',
      context: execCtx,
    });
    assert.equal(staged.receipt.status, 'succeeded');

    const committed = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.git_commit',
      input: { message: 'commit via grantbound capability' },
      purpose: 'coding',
      context: execCtx,
    });
    assert.equal(committed.receipt.status, 'succeeded');
    assert.equal((committed.result as { subject: string }).subject, 'commit via grantbound capability');

    const branches = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.git_branch',
      input: { action: 'list' },
      purpose: 'coding',
      context: execCtx,
    });
    assert.equal(branches.receipt.status, 'succeeded');
    assert.ok((branches.result as { count: number }).count >= 2);

    // Commit in worktree, merge via capability, remove via capability
    await writeFile(join(wtPath, 'from-wt.txt'), 'hello from worktree\n', 'utf8');
    await gitStageFiles(wtPath, ['from-wt.txt']);
    await gitCommit(wtPath, 'worktree change');

    const merged = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.git_worktree_merge',
      input: { path: wtPath, strategy: 'merge' },
      purpose: 'coding',
      context: execCtx,
    });
    assert.equal(merged.receipt.status, 'succeeded');
    assert.equal((merged.result as { merged: boolean }).merged, true);
    assert.equal(await readFile(join(repo, 'from-wt.txt'), 'utf8'), 'hello from worktree\n');

    const removed = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.git_worktree_remove',
      input: { path: wtPath, deleteBranch: true },
      purpose: 'coding',
      context: execCtx,
    });
    assert.equal(removed.receipt.status, 'succeeded');
    assert.equal((removed.result as { removed: boolean }).removed, true);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
