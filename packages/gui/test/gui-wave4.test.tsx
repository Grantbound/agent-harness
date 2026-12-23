import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { InboxView } from '../src/components/InboxView';
import { ReviewDiffPane, formatReviewCommentsPrompt } from '../src/components/ReviewDiffPane';
import { FileTreeEditor } from '../src/components/FileTreeEditor';
import { TerminalPane, parseAnsiText } from '../src/components/TerminalPane';
import { BrowserPreviewPane } from '../src/components/BrowserPreviewPane';
import { AutomationsPage } from '../src/components/AutomationsPage';
import { CompactStepsBar, PlanStepsPane } from '../src/components/PlanStepsPane';
import { AskUserModal } from '../src/components/AskUserModal';
import { CommandPalette } from '../src/components/CommandPalette';
import { SlashMentionPopover, detectComposerTrigger } from '../src/components/SlashMentionPopover';
import {
  HighlightedCode,
  LcsDiffBlock,
  MathBlock,
  MermaidDiagramCard,
  SandboxedHtmlArtifact,
} from '../src/components/RichArtifacts';
import { MarkdownContent } from '../src/components/Markdown';

test('InboxView renders pending approvals with subagent attribution, questions, background tasks, automations, and git summary', () => {
  const html = renderToStaticMarkup(
    React.createElement(InboxView, {
      pendingApprovals: [
        {
          sessionId: 'sess-1',
          approval: {
            requestId: 'req-1',
            sessionId: 'sess-1',
            createdAt: '2026-12-22T22:00:00Z',
            subagentName: 'security-auditor',
            subagentRunId: 'sub_1',
            capability: {
              id: 'workspace.bash',
              operation: 'execute',
              risk: 'high',
              sideEffects: ['shell_execution'],
            },
            input: { command: 'npm test -- --grep policy' },
            preview: {
              summary: 'Run npm test -- --grep policy',
              risk: 'high',
              sideEffects: ['shell_execution'],
            },
            decision: { decision: 'needs_confirmation', reasonCode: 'CONFIRM_EXEC' },
          },
        },
      ],
      pendingQuestions: [
        {
          id: 'q-1',
          sessionId: 'sess-1',
          title: 'Choose Deployment Target',
          createdAt: '2026-12-22T22:01:00Z',
          questions: [
            {
              id: 'target',
              question: 'Which environment should receive the canary?',
              options: ['Staging', 'Production'],
              recommendedIndex: 0,
            },
          ],
        },
      ],
      runningSessionIds: ['sess-1'],
      sessions: [
        {
          subject: 'agent:coder',
          runId: 'sess-1',
          title: 'Harden Policy Pipeline',
          approvalMode: 'ask',
          eventCount: 12,
          updatedAt: '2026-12-22T22:02:00Z',
        },
      ],
      activeSubagents: [
        {
          runId: 'sub_1',
          name: 'security-auditor',
          subjectId: 'agent:sub:security-auditor',
          parentSessionId: 'sess-1',
          goal: 'Verify Priority-50 guardrails',
          allow: ['workspace.read'],
          background: true,
          status: 'running',
          startedAt: '2026-12-22T22:00:00Z',
          updatedAt: '2026-12-22T22:02:00Z',
          turns: 3,
          activeTool: 'workspace.read',
          provenance: ['untrusted_external'],
          delegationIds: ['del-1'],
          logs: [],
        },
      ],
      activeBgTasks: [
        {
          id: 'bg-1',
          label: 'Vite Dev Server',
          command: 'npm run dev',
          cwd: '/tmp/ws',
          status: 'running',
          pid: 4242,
          exitCode: null,
          startedAt: '2026-12-22T21:55:00Z',
          urls: ['http://127.0.0.1:5173'],
          ports: [5173],
          outputBytes: 1024,
          truncated: false,
        },
      ],
      recentAutomations: [
        {
          id: 'arun-1',
          automationId: 'auto-1',
          automationName: 'Nightly Audit',
          sessionId: 'sess-auto-1',
          status: 'completed',
          startedAt: '2026-12-22T20:00:00Z',
          finishedAt: '2026-12-22T20:02:00Z',
          summary: 'All 42 checks passed',
        },
      ],
      gitSummary: {
        root: '/tmp/ws',
        branch: 'feat/wave4',
        headCommit: 'abc1234',
        detached: false,
        upstream: 'origin/feat/wave4',
        ahead: 2,
        behind: 0,
        clean: false,
        staged: [{ path: 'src/index.ts', indexStatus: 'M', workTreeStatus: ' ', statusCode: 'M ' }],
        unstaged: [{ path: 'src/app.ts', indexStatus: ' ', workTreeStatus: 'M', statusCode: ' M' }],
        untracked: [],
        conflicted: [],
        files: [
          { path: 'src/index.ts', indexStatus: 'M', workTreeStatus: ' ', statusCode: 'M ' },
          { path: 'src/app.ts', indexStatus: ' ', workTreeStatus: 'M', statusCode: ' M' },
        ],
      },
      onResolveApproval: async () => {},
      onAnswerQuestion: async () => {},
      onSkipQuestion: async () => {},
      onOpenSession: () => {},
    }),
  );

  assert.match(html, /Harden Policy Pipeline/);
  assert.match(html, /security-auditor/);
  assert.match(html, /npm test -- --grep policy/);
  assert.match(html, /Choose Deployment Target/);
  assert.match(html, /Which environment should receive the canary\?/);
  assert.match(html, /Vite Dev Server/);
  assert.match(html, /http:\/\/127\.0\.0\.1:5173/);
  assert.match(html, /Nightly Audit/);
  assert.match(html, /feat\/wave4/);
});

test('ReviewDiffPane renders git status, diffs, worktrees and formatReviewCommentsPrompt groups & sorts comments', () => {
  const prompt = formatReviewCommentsPrompt([
    {
      id: 'c2',
      filePath: 'src/auth.ts',
      lineNumber: 42,
      side: 'new',
      lineContent: '  return allowAll();',
      comment: 'Must enforce denyByDefault()',
      createdAt: '2026-12-22T22:00:00Z',
    },
    {
      id: 'c1',
      filePath: 'src/auth.ts',
      lineNumber: 12,
      side: 'old',
      lineContent: 'const mode = "legacy";',
      comment: 'Remove dead legacy constant',
      createdAt: '2026-12-22T22:00:01Z',
    },
    {
      id: 'c3',
      filePath: 'src/ui.tsx',
      lineNumber: 8,
      side: 'new',
      lineContent: 'export function Card() {}',
      comment: 'Add aria-label',
      createdAt: '2026-12-22T22:00:02Z',
    },
  ]);

  assert.match(prompt, /following 3 code review comments:/);
  assert.match(prompt, /### src\/auth\.ts/);
  assert.match(prompt, /### src\/ui\.tsx/);
  assert.match(prompt, /\*\*src\/auth\.ts:12\*\* \(old line\)/);
  assert.match(prompt, /\*\*src\/auth\.ts:42\*\* \(line\)/);
  assert.ok(prompt.indexOf('src/auth.ts:12') < prompt.indexOf('src/auth.ts:42'));

  const html = renderToStaticMarkup(
    React.createElement(ReviewDiffPane, {
      status: {
        root: '/tmp/repo',
        branch: 'feat/studio',
        headCommit: '99aabb1',
        detached: false,
        upstream: 'origin/feat/studio',
        ahead: 1,
        behind: 0,
        clean: false,
        staged: [],
        unstaged: [{ path: 'src/auth.ts', indexStatus: ' ', workTreeStatus: 'M', statusCode: ' M' }],
        untracked: [],
        conflicted: [],
        files: [{ path: 'src/auth.ts', indexStatus: ' ', workTreeStatus: 'M', statusCode: ' M' }],
      },
      diffs: [
        {
          path: 'src/auth.ts',
          oldPath: null,
          status: 'modified',
          binary: false,
          additions: 1,
          deletions: 1,
          rawHeader: 'diff --git a/src/auth.ts b/src/auth.ts',
          rawPatch: '@@ -1,2 +1,2 @@\n-const ok = false;\n+const ok = true;\n',
          hunks: [
            {
              header: '@@ -1,2 +1,2 @@',
              oldStart: 1,
              oldLines: 2,
              newStart: 1,
              newLines: 2,
              patch: '@@ -1,2 +1,2 @@\n-const ok = false;\n+const ok = true;\n',
              lines: [
                { kind: 'del', content: 'const ok = false;', oldLineNumber: 1, newLineNumber: null },
                { kind: 'add', content: 'const ok = true;', oldLineNumber: null, newLineNumber: 1 },
              ],
            },
          ],
        },
      ],
      scope: 'uncommitted',
      onChangeScope: () => {},
      branches: [
        {
          name: 'feat/studio',
          ref: 'refs/heads/feat/studio',
          current: true,
          isRemote: false,
          commit: '99aabb1',
          upstream: 'origin/feat/studio',
          track: 'ahead 1',
          subject: 'Add studio pane',
        },
      ],
      worktrees: [
        {
          path: '/tmp/repo',
          head: '99aabb1',
          branch: 'feat/studio',
          branchRef: 'refs/heads/feat/studio',
          bare: false,
          detached: false,
          locked: false,
          prunable: false,
          isMain: true,
        },
      ],
      onRefresh: () => {},
    }),
  );

  assert.match(html, /feat\/studio/);
  assert.match(html, /src\/auth\.ts/);
  assert.match(html, /const ok = false;/);
  assert.match(html, /const ok = true;/);
});

test('FileTreeEditor renders directory tree, highlighted TypeScript file content, and diagnostics', () => {
  const html = renderToStaticMarkup(
    React.createElement(FileTreeEditor, {
      tree: [
        {
          name: 'src',
          path: 'src',
          kind: 'dir',
          children: [
            { name: 'policy.ts', path: 'src/policy.ts', kind: 'file', sizeBytes: 128 },
            { name: 'README.md', path: 'src/README.md', kind: 'file', sizeBytes: 64 },
          ],
        },
        { name: 'package.json', path: 'package.json', kind: 'file', sizeBytes: 420 },
      ],
      selectedPath: 'src/policy.ts',
      fileContent: {
        path: 'src/policy.ts',
        content: 'export const defaultEffect = "deny";\nexport function evaluate(x: number): boolean {\n  return x > 0;\n}',
        sizeBytes: 102,
        truncated: false,
        kind: 'code',
      },
      diagnostics: [
        {
          file: 'src/policy.ts',
          line: 2,
          column: 17,
          severity: 'warning',
          code: 'TS6133',
          message: 'Consider validating negative bounds',
          source: 'tsc',
        },
      ],
      onSelectFile: () => {},
      onSaveFile: async () => {},
      onRefreshTree: () => {},
    }),
  );

  assert.match(html, /package\.json/);
  assert.match(html, /src\/policy\.ts/);
  assert.match(html, /defaultEffect/);
  assert.match(html, /evaluate/);
  assert.match(html, /Consider validating negative bounds/);
});

test('TerminalPane and parseAnsiText parse SGR sequences and render terminal & background task views', () => {
  const spans = parseAnsiText('\x1b[1;32mPASS\x1b[0m plain \x1b[38;2;10;20;30mrgb\x1b[0m \x1b[38;5;196m256\x1b[0m');
  assert.equal(spans.length, 5);
  assert.equal(spans[0]?.text, 'PASS');
  assert.equal(spans[0]?.style.bold, true);
  assert.equal(spans[0]?.style.color, 'var(--allow)');
  assert.equal(spans[1]?.text, ' plain ');
  assert.equal(spans[1]?.style.bold, undefined);
  assert.equal(spans[2]?.text, 'rgb');
  assert.equal(spans[2]?.style.color, 'rgb(10, 20, 30)');
  assert.equal(spans[4]?.text, '256');
  assert.match(spans[4]?.style.color ?? '', /^rgb\(/);

  // Carriage return overwrites prior progress text on the same line
  const crSpans = parseAnsiText('loading 10%\rloading 100%');
  assert.equal(crSpans.map(s => s.text).join(''), 'loading 100%');

  const termHtml = renderToStaticMarkup(
    React.createElement(TerminalPane, {
      terminals: [
        {
          id: 'term-1',
          title: 'Shell 1',
          cwd: '/tmp/ws',
          status: 'running',
          backend: 'python3',
        },
      ],
      terminalBuffers: { 'term-1': '\x1b[32mAll tests green\x1b[0m\n' },
      activeTerminalId: 'term-1',
      onCreateTerminal: () => {},
      onWriteTerminal: () => {},
      onKillTerminal: () => {},
      backgroundTasks: [
        {
          id: 'bg-1',
          label: 'API Dev',
          command: 'npm run dev',
          cwd: '/tmp/ws',
          status: 'running',
          startedAt: '2026-12-22T22:00:00Z',
          urls: ['http://127.0.0.1:4110'],
          ports: [4110],
        },
      ],
      onStartBgTask: () => {},
      onStopBgTask: () => {},
      initialSubTab: 'terminals',
    }),
  );
  assert.match(termHtml, /Shell 1/);
  assert.match(termHtml, /All tests green/);

  const bgHtml = renderToStaticMarkup(
    React.createElement(TerminalPane, {
      terminals: [],
      backgroundTasks: [
        {
          id: 'bg-1',
          label: 'API Dev',
          command: 'npm run dev',
          cwd: '/tmp/ws',
          status: 'running',
          startedAt: '2026-12-22T22:00:00Z',
          urls: ['http://127.0.0.1:4110'],
          ports: [4110],
        },
      ],
      onCreateTerminal: () => {},
      onWriteTerminal: () => {},
      onKillTerminal: () => {},
      onStartBgTask: () => {},
      onStopBgTask: () => {},
      initialSubTab: 'background',
    }),
  );
  assert.match(bgHtml, /API Dev/);
  assert.match(bgHtml, /http:\/\/127\.0\.0\.1:4110/);
});

test('BrowserPreviewPane renders agent browser telemetry and localhost live preview targets', () => {
  const agentHtml = renderToStaticMarkup(
    React.createElement(BrowserPreviewPane, {
      initialMode: 'agent',
      browserState: {
        id: 'br-1',
        url: 'http://127.0.0.1:5173/dashboard',
        title: 'Grantbound Dashboard',
        status: 'active',
        viewport: { width: 1280, height: 720 },
        driver: 'http-dom',
        consoleLogs: [
          { level: 'error', text: 'Uncaught ReferenceError: foo is not defined', timestamp: '2026-12-22T22:00:00Z' },
        ],
        networkLogs: [
          { method: 'GET', url: 'http://127.0.0.1:5173/api/health', status: 200, ok: true, durationMs: 14, timestamp: '2026-12-22T22:00:00Z' },
        ],
      },
      previewTargets: [
        { port: 5173, host: '127.0.0.1', url: 'http://127.0.0.1:5173', latencyMs: 3 },
      ],
      onNavigate: () => {},
      onScreenshot: () => {},
      onClickBrowser: () => {},
      onTypeBrowser: () => {},
      onSetHumanControl: () => {},
      onRefreshPorts: () => {},
      onSendErrorsToAgent: () => {},
    }),
  );
  assert.match(agentHtml, /http:\/\/127\.0\.0\.1:5173\/dashboard/);
  assert.match(agentHtml, /Uncaught ReferenceError: foo is not defined/);
  assert.match(agentHtml, /HTTP-DOM/);
  assert.match(agentHtml, /untrusted_external · P50/);

  const previewHtml = renderToStaticMarkup(
    React.createElement(BrowserPreviewPane, {
      initialMode: 'preview',
      previewUrl: 'http://127.0.0.1:5173/',
      previewTargets: [
        { port: 5173, host: '127.0.0.1', url: 'http://127.0.0.1:5173', latencyMs: 3 },
      ],
      onNavigate: () => {},
      onScreenshot: () => {},
      onClickBrowser: () => {},
      onTypeBrowser: () => {},
      onSetHumanControl: () => {},
      onRefreshPorts: () => {},
    }),
  );
  assert.match(previewHtml, /5173/);
  assert.match(previewHtml, /<iframe/);
});

test('AutomationsPage renders cron & one-off schedules, states, and run history', () => {
  const html = renderToStaticMarkup(
    React.createElement(AutomationsPage, {
      automations: [
        {
          id: 'auto-1',
          name: 'Weekday Dependency Audit',
          prompt: 'Run npm audit and report critical CVEs',
          scheduleType: 'cron',
          cronExpression: '0 9 * * 1-5',
          timeZone: 'America/New_York',
          state: 'active',
          sessionMode: 'new',
          approvalMode: 'plan',
          worktree: true,
          nextRunAt: '2026-12-23T14:00:00Z',
          createdAt: '2026-12-20T10:00:00Z',
          updatedAt: '2026-12-22T10:00:00Z',
        },
        {
          id: 'auto-2',
          name: 'Release Smoke Check',
          prompt: 'Verify changelog before tagging',
          scheduleType: 'one_off',
          fireAt: '2026-12-24T18:00:00Z',
          timeZone: 'UTC',
          state: 'paused',
          sessionMode: 'same',
          approvalMode: 'ask',
          createdAt: '2026-12-21T10:00:00Z',
          updatedAt: '2026-12-22T10:00:00Z',
        },
      ],
      allRuns: [
        {
          id: 'run-1',
          automationId: 'auto-1',
          sessionId: 'sess-run-1',
          status: 'completed',
          startedAt: '2026-12-22T14:00:00Z',
          finishedAt: '2026-12-22T14:01:30Z',
          summary: 'Zero high-severity advisories found.',
        },
      ],
      onCreateAutomation: async () => {},
      onUpdateAutomation: async () => {},
      onDeleteAutomation: async () => {},
      onRunNow: async () => {},
    }),
  );

  assert.match(html, /Weekday Dependency Audit/);
  assert.match(html, /0 9 \* \* 1-5/);
  assert.match(html, /America\/New_York/);
  assert.match(html, /Release Smoke Check/);
  assert.match(html, /Policy-bounded scheduled execution/);
  assert.match(html, /History \(1\)|1 run/);
});

test('PlanStepsPane and CompactStepsBar render plan approval, checklist steps, and swarm board tabs', () => {
  const steps = [
    { id: 's1', title: 'Audit routes', status: 'done' as const },
    { id: 's2', title: 'Write GUI tests', status: 'in_progress' as const, detail: 'Wave 4 coverage' },
    { id: 's3', title: 'Run live smoke test', status: 'pending' as const },
  ];

  const compactHtml = renderToStaticMarkup(
    React.createElement(CompactStepsBar, {
      steps,
      focus: 'Write GUI tests',
      defaultExpanded: true,
      onOpenPane: () => {},
    }),
  );
  assert.match(compactHtml, /1\/3/);
  assert.match(compactHtml, /Write GUI tests/);
  assert.match(compactHtml, /Audit routes/);

  const planHtml = renderToStaticMarkup(
    React.createElement(PlanStepsPane, {
      initialTab: 'plan',
      plan: {
        sessionId: 'sess-1',
        title: 'Wave 5 Verification Plan',
        markdown: '# Goals\n1. Verify build\n2. Verify live HTTP routes',
        status: 'awaiting_approval',
        comments: [
          {
            id: 'pc-1',
            lineStart: 2,
            lineEnd: 2,
            quote: '1. Verify build',
            body: 'Also check typecheck',
            resolved: false,
            createdAt: '2026-12-22T22:00:00Z',
          },
        ],
        updatedAt: '2026-12-22T22:00:00Z',
      },
      steps,
      onApprovePlan: () => {},
      onAddPlanComment: () => {},
    }),
  );
  assert.match(planHtml, /Wave 5 Verification Plan/);
  assert.match(planHtml, /Awaiting Approval/);
  assert.match(planHtml, /Also check typecheck/);

  const swarmHtml = renderToStaticMarkup(
    React.createElement(PlanStepsPane, {
      initialTab: 'swarm',
      swarmMessages: [
        {
          seq: 1,
          channel: 'general',
          sender: 'final-verifier',
          text: '@coordinator Running smoke verification now',
          mentions: ['coordinator'],
          createdAt: '2026-12-22T22:05:00Z',
        },
      ],
      swarmTasks: [
        {
          id: 't1',
          channel: 'general',
          title: 'Smoke test HTTP endpoints',
          description: 'Hit all Wave 3 routes',
          status: 'in_progress',
          owner: 'final-verifier',
          createdBy: 'coordinator',
          createdAt: '2026-12-22T22:00:00Z',
          updatedAt: '2026-12-22T22:05:00Z',
        },
      ],
      onPostSwarmMessage: () => {},
    }),
  );
  assert.match(swarmHtml, /Smoke test HTTP endpoints/);
  assert.match(swarmHtml, /Running smoke verification now/);
});

test('AskUserModal renders inline and modal variants with single-select, multi-select, recommended badge, and write-in input', () => {
  const pendingQuestion = {
    id: 'ask-1',
    sessionId: 'sess-1',
    title: 'Clarify Storage Strategy',
    createdAt: '2026-12-22T22:00:00Z',
    questions: [
      {
        id: 'db',
        question: 'Which local database should we use?',
        options: ['SQLite (Embedded)', 'PostgreSQL'],
        recommendedIndex: 0,
      },
      {
        id: 'features',
        question: 'Select optional safeguards to enable',
        options: ['Audit hash chain', 'Receipt undo'],
        multiSelect: true,
      },
    ],
  };

  const inlineHtml = renderToStaticMarkup(
    React.createElement(AskUserModal, {
      question: pendingQuestion,
      variant: 'inline',
      onAnswer: () => {},
      onSkip: () => {},
    }),
  );
  assert.match(inlineHtml, /Clarify Storage Strategy/);
  assert.match(inlineHtml, /SQLite \(Embedded\)/);
  assert.match(inlineHtml, /Recommended/i);
  assert.match(inlineHtml, /Audit hash chain/);
  assert.match(inlineHtml, /Skip/);

  const modalHtml = renderToStaticMarkup(
    React.createElement(AskUserModal, {
      question: pendingQuestion,
      variant: 'modal',
      onAnswer: () => {},
      onSkip: () => {},
      onClose: () => {},
    }),
  );
  assert.match(modalHtml, /modal-card/);
  assert.match(modalHtml, /Clarify Storage Strategy/);
});

test('CommandPalette renders modes, files, sessions, and keyboard shortcuts cheatsheet (and nothing when closed)', () => {
  const closedHtml = renderToStaticMarkup(
    React.createElement(CommandPalette, {
      open: false,
      onClose: () => {},
    }),
  );
  assert.equal(closedHtml, '');

  const allHtml = renderToStaticMarkup(
    React.createElement(CommandPalette, {
      open: true,
      mode: 'all',
      onClose: () => {},
      sessions: [
        {
          subject: 'sess-alpha',
          runId: 'run-alpha',
          title: 'Refactor Policy Engine',
          eventCount: 5,
          updatedAt: '2026-12-22T22:00:00Z',
        },
      ],
      workspaceFiles: ['src/policy.ts', 'packages/server/src/http.ts'],
      currentApprovalMode: 'ask',
      currentTheme: 'dark',
      onSwitchMode: () => {},
      onSetTheme: () => {},
      onOpenFile: () => {},
      onSelectSession: () => {},
    }),
  );
  assert.match(allHtml, /Refactor Policy Engine/);
  assert.match(allHtml, /Switch Mode: Plan/);
  assert.match(allHtml, /Switch Mode: Explore/);
  assert.match(allHtml, /Switch Mode: Debug/);

  const filesHtml = renderToStaticMarkup(
    React.createElement(CommandPalette, {
      open: true,
      mode: 'files',
      onClose: () => {},
      workspaceFiles: ['src/policy.ts', 'packages/server/src/http.ts'],
      onOpenFile: () => {},
    }),
  );
  assert.match(filesHtml, /policy\.ts/);
  assert.match(filesHtml, /http\.ts/);
  assert.match(filesHtml, /packages\/server\/src/);

  const shortcutsHtml = renderToStaticMarkup(
    React.createElement(CommandPalette, {
      open: true,
      mode: 'shortcuts',
      onClose: () => {},
    }),
  );
  assert.match(shortcutsHtml, /Open Command Palette/);
  assert.match(shortcutsHtml, /Toggle Integrated Terminal/);
});

test('SlashMentionPopover and detectComposerTrigger distinguish triggers from URLs, paths, and emails', () => {
  assert.deepEqual(detectComposerTrigger('/plan', 5), { kind: 'slash', query: 'plan', startIndex: 0 });
  assert.deepEqual(detectComposerTrigger('hello\n/com', 10), { kind: 'slash', query: 'com', startIndex: 6 });
  assert.equal(detectComposerTrigger('check src/app.ts', 16), null);
  assert.equal(detectComposerTrigger('visit https://example.com/docs', 30), null);

  assert.deepEqual(detectComposerTrigger('review @diff', 12), { kind: 'mention', query: 'diff', startIndex: 7 });
  assert.deepEqual(detectComposerTrigger('@src/a', 6), { kind: 'mention', query: 'src/a', startIndex: 0 });
  assert.equal(detectComposerTrigger('contact alice@example.com', 25), null);

  const slashHtml = renderToStaticMarkup(
    React.createElement(SlashMentionPopover, {
      trigger: { kind: 'slash', query: 'pl', startIndex: 0 },
      skills: [{ name: 'playwright-audit', description: 'Run browser checks', path: '.harness/skills/playwright-audit/SKILL.md' }],
      onSelectCommand: () => {},
      onSelectMention: () => {},
      onDismiss: () => {},
    }),
  );
  assert.match(slashHtml, /\/plan/);
  assert.match(slashHtml, /playwright-audit/);

  const mentionHtml = renderToStaticMarkup(
    React.createElement(SlashMentionPopover, {
      trigger: { kind: 'mention', query: '', startIndex: 0 },
      workspaceFiles: ['src/policy.ts'],
      connectors: [{ name: 'github', description: 'GitHub MCP', status: 'connected' }],
      rules: [{ id: 'r1', label: 'Deny .env writes', description: 'Protected secret path' }],
      onSelectCommand: () => {},
      onSelectMention: () => {},
      onDismiss: () => {},
    }),
  );
  assert.match(mentionHtml, /@diff/);
  assert.match(mentionHtml, /@terminal/);
  assert.match(mentionHtml, /@file/);
  assert.match(mentionHtml, /@mcp/);

  const fileMentionHtml = renderToStaticMarkup(
    React.createElement(SlashMentionPopover, {
      trigger: { kind: 'mention', query: 'file:policy', startIndex: 0 },
      workspaceFiles: ['src/policy.ts', 'src/other.ts'],
      onSelectCommand: () => {},
      onSelectMention: () => {},
      onDismiss: () => {},
    }),
  );
  assert.match(fileMentionHtml, /src\/policy\.ts/);

  const mcpMentionHtml = renderToStaticMarkup(
    React.createElement(SlashMentionPopover, {
      trigger: { kind: 'mention', query: 'mcp:git', startIndex: 0 },
      connectors: [{ name: 'github', description: 'GitHub MCP', status: 'connected' }],
      onSelectCommand: () => {},
      onSelectMention: () => {},
      onDismiss: () => {},
    }),
  );
  assert.match(mcpMentionHtml, /github/);
});

test('RichArtifacts renders HighlightedCode, MermaidDiagramCard, MathBlock, SandboxedHtmlArtifact, and LcsDiffBlock', () => {
  const codeHtml = renderToStaticMarkup(
    React.createElement(HighlightedCode, {
      code: 'export const limit = 42;\n// comment',
      language: 'ts',
      showLineNumbers: true,
    }),
  );
  assert.match(codeHtml, /export/);
  assert.match(codeHtml, /42/);
  assert.match(codeHtml, /\/\/ comment/);

  const flowHtml = renderToStaticMarkup(
    React.createElement(MermaidDiagramCard, {
      code: 'flowchart LR\n  A[Request] --> B{Grantbound}\n  B -->|Allow| C((Execute))',
      title: 'Policy Flow',
    }),
  );
  assert.match(flowHtml, /Policy Flow/);
  assert.match(flowHtml, /<svg/);
  assert.match(flowHtml, /Grantbound/);

  const seqHtml = renderToStaticMarkup(
    React.createElement(MermaidDiagramCard, {
      code: 'sequenceDiagram\n  User->>Agent: Run task\n  Agent-->>User: Result',
    }),
  );
  assert.match(seqHtml, /Mermaid · Sequence/);
  assert.match(seqHtml, /<svg/);
  assert.match(seqHtml, /Run task/);

  const mathHtml = renderToStaticMarkup(
    React.createElement(MathBlock, {
      tex: '\\sum_{i=1}^{n} \\alpha_i = \\frac{x^2}{2}',
    }),
  );
  assert.match(mathHtml, /role="math"/);
  assert.match(mathHtml, /∑/);
  assert.match(mathHtml, /α/);

  const widgetHtml = renderToStaticMarkup(
    React.createElement(SandboxedHtmlArtifact, {
      html: '<button>Click me</button>',
      title: 'Demo Counter',
    }),
  );
  assert.match(widgetHtml, /Demo Counter/);
  assert.match(widgetHtml, /Sandboxed/);
  assert.match(widgetHtml, /Render Preview/);
  assert.match(widgetHtml, /never enter credentials or secrets here/i);

  const diffHtml = renderToStaticMarkup(
    React.createElement(LcsDiffBlock, {
      oldText: 'line1\noldValue\nline3',
      newText: 'line1\nnewValue\nline3',
      filePath: 'src/config.ts',
    }),
  );
  assert.match(diffHtml, /src\/config\.ts/);
  assert.match(diffHtml, /oldValue/);
  assert.match(diffHtml, /newValue/);

  const batchDiffHtml = renderToStaticMarkup(
    React.createElement(LcsDiffBlock, {
      oldText: '',
      newText: '',
      filePath: 'src/multi.ts',
      edits: [
        { oldText: 'const a = 1;', newText: 'const a = 2;', label: 'First edit' },
        { oldText: 'const b = 3;', newText: 'const b = 4;', label: 'Second edit' },
      ],
    }),
  );
  assert.match(batchDiffHtml, /First edit/);
  assert.match(batchDiffHtml, /Second edit/);
});

test('MarkdownContent keeps currency amounts literal while rendering inline/display math, Mermaid, and sandboxed HTML widgets', () => {
  const md = [
    'Pricing: starter costs $100, pro costs $50-$75, and add-ons cost $5 and $10 per seat ($5.99 promo).',
    '',
    'Math formula: $x^2 + y^2 = z^2$ and Greek $\\alpha + \\beta$.',
    '',
    '$$',
    '\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}',
    '$$',
    '',
    '```mermaid title="Auth Gate"',
    'flowchart TD',
    '  A[Tool Call] --> B[Policy Check]',
    '```',
    '',
    '```html-widget title="KPI Card"',
    '<div class="kpi">99.9% uptime</div>',
    '```',
  ].join('\n');

  const html = renderToStaticMarkup(React.createElement(MarkdownContent, { text: md }));

  // Currency values must remain plain text and NEVER become role="math"
  assert.match(html, /\$100/);
  assert.match(html, /\$50-\$75/);
  assert.match(html, /\$5 and \$10/);
  assert.match(html, /\$5\.99/);
  assert.doesNotMatch(html, /aria-label="100"/);
  assert.doesNotMatch(html, /aria-label="5 and "/);

  // Inline and display math render via MathBlock (role="math")
  assert.match(html, /role="math"[^>]*aria-label="x\^2 \+ y\^2 = z\^2"/);
  assert.match(html, /role="math"[^>]*aria-label="\\alpha \+ \\beta"/);
  assert.match(html, /∑/);

  // Mermaid fenced block renders SVG card
  assert.match(html, /Auth Gate/);
  assert.match(html, /<svg/);
  assert.match(html, /Policy Check/);

  // html-widget fenced block renders SandboxedHtmlArtifact click-to-preview card
  assert.match(html, /KPI Card/);
  assert.match(html, /Sandboxed/);
  assert.match(html, /Render Preview/);
});
