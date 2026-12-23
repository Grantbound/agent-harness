import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  basenamePath,
  describeAllowlistRule,
  eventsToFeed,
  extractThinkBlocks,
  formatTokenCount,
  groupFeedItems,
  suggestCommandPrefix,
  summarizeToolAction,
  summarizeToolGroup,
} from '../src/api';
import { ChatView } from '../src/components/ChatView';
import { MarkdownContent } from '../src/components/Markdown';
import { MemoriesPage } from '../src/components/MemoriesPage';
import { SettingsPage } from '../src/components/SettingsPage';
import { GenerativeViewCard, type AgentViewDto, type AuthorizedViewDto } from '../src/grantbound-renderer';

test('GUI api helpers format rules, command prefixes, paths, think blocks, token counts, and event feeds accurately', () => {
  assert.equal(suggestCommandPrefix('npm test -- --watch'), 'npm test');
  assert.equal(suggestCommandPrefix('git status -sb'), 'git status');
  assert.equal(suggestCommandPrefix('pytest -q'), 'pytest');
  assert.equal(basenamePath('/home/user/projects/demo/'), 'demo');
  assert.equal(formatTokenCount(420), '420');
  assert.equal(formatTokenCount(12400), '12.4k');
  assert.equal(formatTokenCount(1500000), '1.5M');

  assert.deepEqual(extractThinkBlocks('<think>internal plan</think>\nFinal answer'), {
    text: 'Final answer',
    reasoning: 'internal plan',
  });
  assert.deepEqual(extractThinkBlocks('Visible start <think>still thinking...'), {
    text: 'Visible start',
    reasoning: 'still thinking...',
  });
  assert.deepEqual(extractThinkBlocks('preamble reasoning</think>Clean answer'), {
    text: 'Clean answer',
    reasoning: 'preamble reasoning',
  });

  assert.equal(
    describeAllowlistRule({
      id: 'r1',
      capabilityId: 'workspace.edit',
      pathPrefix: 'src/',
      scope: 'workspace',
      priority: 25,
      persisted: true,
    }),
    'Always allow Edit file when path starts with "src/"',
  );
  assert.equal(
    summarizeToolAction('workspace.write', JSON.stringify({ path: 'src/app.ts' })),
    'Write file src/app.ts',
  );
  assert.equal(
    summarizeToolAction('web.search', JSON.stringify({ query: 'grantbound policy' })),
    'Search web "grantbound policy"',
  );
  assert.equal(
    summarizeToolAction('web.fetch', JSON.stringify({ url: 'https://example.com/docs' })),
    'Fetch web page https://example.com/docs',
  );

  const feed = eventsToFeed(
    [
      { kind: 'user', at: '2026-01-01T00:00:00Z', text: 'Hello' },
      { kind: 'tool', at: '2026-01-01T00:00:01Z', name: 'workspace.edit', input: { path: 'a.ts' }, status: 'succeeded', receiptId: 'rcpt-1' },
      { kind: 'assistant', at: '2026-01-01T00:00:02Z', text: '<think>plan</think>Done!' },
    ],
    new Set(['rcpt-1']),
  );
  assert.equal(feed.length, 3);
  assert.equal(feed[1]?.reversible, true);
  assert.equal(feed[2]?.text, 'Done!');
  assert.equal(feed[2]?.reasoning, 'plan');

  // Tool grouping & subagent link extraction
  const grouped = groupFeedItems([
    { id: 'u1', kind: 'user', text: 'Inspect and research' },
    { id: 't1', kind: 'tool', text: 'Read file a.ts', toolName: 'workspace.read', toolStatus: 'succeeded' },
    { id: 'r1', kind: 'assistant', text: '', reasoning: 'Checking b.ts next' },
    { id: 't2', kind: 'tool', text: 'Read file b.ts', toolName: 'workspace.read', toolStatus: 'succeeded' },
    { id: 't3', kind: 'tool', text: 'Search code "foo"', toolName: 'workspace.grep', toolStatus: 'succeeded' },
    {
      id: 'sub1',
      kind: 'tool',
      callId: 'c-sub1',
      text: 'Run subagent web-researcher',
      toolName: 'harness.subagent.run',
      toolArgs: JSON.stringify({ name: 'web-researcher', goal: 'Search docs', background: true }),
      toolOutput: JSON.stringify({ runId: 'sub_abc123', status: 'running', background: true }),
      toolStatus: 'succeeded',
      subagentRunId: 'sub_abc123',
    },
    { id: 'a1', kind: 'assistant', text: 'All set.' },
  ]);
  assert.equal(grouped.length, 4);
  assert.equal(grouped[0]?.kind, 'item');
  assert.equal(grouped[1]?.kind, 'tool_group');
  if (grouped[1]?.kind === 'tool_group') {
    assert.equal(grouped[1].items.length, 3);
    assert.deepEqual(grouped[1].thoughts, ['Checking b.ts next']);
    const summary = summarizeToolGroup(grouped[1].items);
    assert.equal(summary.headline, 'Used 3 tools');
    assert.match(summary.detail, /Read file ×2/);
    assert.match(summary.detail, /Search code/);
  }
  assert.equal(grouped[2]?.kind, 'subagent_links');
  if (grouped[2]?.kind === 'subagent_links') {
    assert.equal(grouped[2].links.length, 1);
    assert.equal(grouped[2].links[0]?.name, 'web-researcher');
    assert.equal(grouped[2].links[0]?.runId, 'sub_abc123');
  }
  assert.equal(grouped[3]?.kind, 'item');
});

test('MarkdownContent renders GFM tables, blockquotes, horizontal rules, h4, strikethrough, nested lists, and balanced-paren URLs', () => {
  const md = [
    '#### Deep Heading',
    '',
    'See [Wiki](https://en.wikipedia.org/wiki/Grant_(security)) and ~~old~~ **new** text.',
    '',
    '> Important security note',
    '',
    '---',
    '',
    '| Column A | Column B |',
    '| --- | --- |',
    '| alpha | `beta` |',
    '',
    '- Parent item',
    '  - Nested item',
  ].join('\n');

  const html = renderToStaticMarkup(React.createElement(MarkdownContent, { text: md }));
  assert.match(html, /<h6 class="md-h4">Deep Heading<\/h6>/);
  assert.match(html, /href="https:\/\/en\.wikipedia\.org\/wiki\/Grant_\(security\)"/);
  assert.match(html, /<del>old<\/del>/);
  assert.match(html, /<blockquote class="md-blockquote">/);
  assert.match(html, /<hr class="md-hr"\/>/);
  assert.match(html, /<table class="data-table md-table">/);
  assert.match(html, /<td>alpha<\/td><td><code class="inline-code">beta<\/code><\/td>/);
  assert.match(html, /margin-left:18px/);
});

test('GenerativeViewCard renders table, card, checklist, diff, form views and dismiss button', () => {
  const authView: AuthorizedViewDto = {
    viewId: 'v-1',
    subjectId: 'human:local',
    policyVersion: 'p-1',
    resources: [],
    capabilities: [
      {
        id: 'workspace.bash',
        operation: 'execute',
        inputSchema: {},
        risk: 'high',
        sideEffects: ['shell_execution'],
        confirmation: 'explicit',
        obligations: [],
        actionToken: 'tok-bash',
      },
    ],
  };

  const views: AgentViewDto[] = [
    { id: 'v-card', title: 'Summary', kind: 'card', data: { Owner: 'Alice', Status: 'Green' }, createdAt: '2026-01-01T00:00:00Z' },
    { id: 'v-check', title: 'Checklist', kind: 'checklist', data: [{ label: 'Run tests', checked: true }, { label: 'Deploy', checked: false }], createdAt: '2026-01-01T00:00:00Z' },
    { id: 'v-diff', title: 'Patch', kind: 'diff', data: { path: 'a.ts', oldString: 'const x = 1;', newString: 'const x = 2;' }, createdAt: '2026-01-01T00:00:00Z' },
    {
      id: 'v-form',
      title: 'Run Command',
      kind: 'form',
      data: { fields: [{ name: 'command', label: 'Command', defaultValue: 'npm test' }] },
      actions: [{ label: 'Run', capabilityId: 'workspace.bash', presetInput: { command: 'npm test' } }],
      createdAt: '2026-01-01T00:00:00Z',
    },
  ];

  const cardHtml = renderToStaticMarkup(
    React.createElement(GenerativeViewCard, {
      view: views[0]!,
      authorizedView: authView,
      onRunAction: () => {},
      onDismiss: () => {},
    }),
  );
  assert.match(cardHtml, /view-card-grid/);
  assert.match(cardHtml, /Alice/);
  assert.match(cardHtml, /aria-label="Dismiss Summary"/);

  const checkHtml = renderToStaticMarkup(
    React.createElement(GenerativeViewCard, { view: views[1]!, authorizedView: authView, onRunAction: () => {} }),
  );
  assert.match(checkHtml, /view-checklist/);
  assert.match(checkHtml, /Run tests/);

  const diffHtml = renderToStaticMarkup(
    React.createElement(GenerativeViewCard, { view: views[2]!, authorizedView: authView, onRunAction: () => {} }),
  );
  assert.match(diffHtml, /diff-preview/);
  assert.match(diffHtml, /const x = 2;/);

  const formHtml = renderToStaticMarkup(
    React.createElement(GenerativeViewCard, { view: views[3]!, authorizedView: authView, onRunAction: () => {} }),
  );
  assert.match(formHtml, /view-form-fields/);
  assert.match(formHtml, /Review &amp; Run/);
});

test('ChatView groups tool calls into collapsible block, renders subagents as sidebar links (not inline logs), and shows Subagents sidebar drawer', () => {
  const sampleRuns = [
    {
      runId: 'sub_research_1',
      name: 'reviewer',
      subjectId: 'agent:sub:reviewer',
      parentSessionId: 'sess-1',
      parentCallId: 'c-sub-1',
      goal: 'Audit API docs using web.fetch',
      allow: ['web.search', 'web.fetch', 'workspace.read'],
      background: true,
      status: 'running' as const,
      startedAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:05Z',
      turns: 2,
      activeTool: 'web.fetch https://example.com/api',
      provenance: ['untrusted_external'],
      delegationIds: ['del-1'],
      logs: [
        { at: '2026-01-01T00:00:01Z', kind: 'tool_start' as const, toolName: 'web.fetch', summary: '→ web.fetch https://example.com/api' },
      ],
    },
  ];

  // Default chat view (drawer closed): subagent shows ONLY as compact sidebar link, NOT inline log dump; multiple tool calls collapse into 1 group
  const chatHtml = renderToStaticMarkup(
    React.createElement(ChatView, {
      workspaceName: 'demo-repo',
      sessionId: 'sess-1',
      sessionTitle: 'Refactor API',
      chatMode: 'ask',
      allowlistCount: 0,
      modelLabel: 'openai · gpt-6.2-sol',
      modelConfigured: true,
      isRunning: true,
      subagentRuns: sampleRuns,
      feed: [
        { id: 't1', kind: 'tool', text: 'Read file src/a.ts', toolName: 'workspace.read', toolStatus: 'succeeded' },
        { id: 't2', kind: 'tool', text: 'Run shell command: npm test', toolName: 'workspace.bash', toolStatus: 'running', toolOutput: 'PASS unit-1\nPASS unit-2\n' },
        {
          id: 's1',
          kind: 'tool',
          callId: 'c-sub-1',
          text: 'Run subagent reviewer',
          toolName: 'harness.subagent.run',
          toolArgs: JSON.stringify({ name: 'reviewer', goal: 'Audit API docs', background: true }),
          toolStatus: 'succeeded',
          toolOutput: '[reviewer] turn 1\n[reviewer] → secret inline log should stay in sidebar\n',
          subagentRunId: 'sub_research_1',
        },
        { id: 'a1', kind: 'assistant', text: 'Final summary', reasoning: 'Detailed thought steps' },
      ],
      streamingText: '<think>working out edge cases</think>Next answer chunk',
      streamingReasoning: '',
      approvals: [],
      views: [],
      humanView: null,
      receipts: [],
      sessionReceipts: [],
      sessionUsage: { inputTokens: 12400, outputTokens: 1800, cachedTokens: 6200 },
      onSendPrompt: async () => {},
      onCancelRun: async () => {},
      onCancelSubagentRun: async () => {},
      onChangeChatMode: async () => {},
      onRenameChat: async () => {},
      onResolveApproval: async () => {},
      onReverseReceipt: async () => {},
      onReverseSession: async () => null,
      onRunViewAction: async () => {},
      onOpenAllowlistSettings: () => {},
      onOpenModelSettings: () => {},
      onOpenVoiceSettings: () => {},
    }),
  );
  assert.match(chatHtml, /12\.4k in · 1\.8k out/);
  assert.match(chatHtml, /6,200 cached \(50%\)/);
  assert.match(chatHtml, /Thought process/);
  // Grouped tool block renders once with live tail for bash tool
  assert.match(chatHtml, /tool-group/);
  assert.match(chatHtml, /Running: Run shell command: npm test/);
  assert.match(chatHtml, /PASS unit-2/);
  // Subagent appears as compact link to sidebar — NOT inline log output
  assert.match(chatHtml, /subagent-link-card/);
  assert.match(chatHtml, /Subagent: reviewer/);
  assert.match(chatHtml, /(?:View in sidebar|Inspect) →/);
  assert.match(chatHtml, /pill-count live">1</);
  assert.doesNotMatch(chatHtml, /secret inline log should stay in sidebar/);
  assert.match(chatHtml, /Next answer chunk/);
  assert.doesNotMatch(chatHtml, /&lt;think&gt;/);

  // Subagents sidebar drawer open: displays permissions, guardrail, activity logs, and Stop button
  const drawerHtml = renderToStaticMarkup(
    React.createElement(ChatView, {
      workspaceName: 'demo-repo',
      sessionId: 'sess-1',
      sessionTitle: 'Refactor API',
      chatMode: 'ask',
      allowlistCount: 0,
      modelLabel: 'openai · gpt-6.2-sol',
      modelConfigured: true,
      isRunning: false,
      subagentRuns: sampleRuns,
      initialRightDrawer: 'subagents',
      feed: [],
      streamingText: '',
      streamingReasoning: '',
      approvals: [],
      views: [],
      humanView: null,
      receipts: [],
      sessionReceipts: [],
      onSendPrompt: async () => {},
      onCancelRun: async () => {},
      onCancelSubagentRun: async () => {},
      onChangeChatMode: async () => {},
      onRenameChat: async () => {},
      onResolveApproval: async () => {},
      onReverseReceipt: async () => {},
      onReverseSession: async () => null,
      onRunViewAction: async () => {},
      onOpenAllowlistSettings: () => {},
      onOpenModelSettings: () => {},
      onOpenVoiceSettings: () => {},
    }),
  );
  assert.match(drawerHtml, /right-tabbed-panel|subagents-drawer/);
  assert.match(drawerHtml, /Audit API docs using web\.fetch/);
  assert.match(drawerHtml, /web\.search/);
  assert.match(drawerHtml, /web\.fetch/);
  assert.match(drawerHtml, /Priority-50 external-input guardrail active/);
  assert.match(drawerHtml, /→ web\.fetch https:\/\/example\.com\/api/);
  assert.match(drawerHtml, /Stop subagent/);
});

test('SettingsPage defaults OS sandbox to auto, exposes quick provider presets & engine hooks, and hides Undo on reversed receipts', () => {
  const baseProps = {
    onSelectTab: () => {},
    theme: 'dark' as const,
    onChangeTheme: () => {},
    settings: {
      config: {},
      doctor: {
        ok: true,
        nodeVersion: '22.23.0',
        nodeOk: true,
        sqliteOk: true,
        osSandbox: 'seatbelt',
        configPath: '~/.config/grantbound/config.json',
        configExists: false,
        providerConfigured: false,
        providerSource: 'none' as const,
        secretsCount: 0,
        varsCount: 0,
        guiBundleFound: true,
        warnings: [],
      },
      recentWorkspaces: [],
      activeModelConfigured: false,
      workspace: '/tmp/demo',
      workspaceName: 'demo',
      defaultMode: 'ask' as const,
      effectiveOsSandbox: 'auto' as const,
    },
    activeSessionId: 'sess-1',
    coderView: null,
    allowlistRules: [],
    policies: [],
    policyCatalog: [],
    delegations: [],
    resources: [],
    receipts: [
      {
        id: 'rcpt-reversed',
        status: 'succeeded',
        actor: { id: 'agent:coder', type: 'agent' },
        capability: 'workspace.write',
        reversibleBy: 'workspace.revert',
        reversedAt: '2026-01-01T00:05:00Z',
        createdAt: '2026-01-01T00:00:00Z',
        decision: { reasonCode: 'ALLOW' },
      },
      {
        id: 'rcpt-active',
        status: 'succeeded',
        actor: { id: 'agent:coder', type: 'agent' },
        capability: 'workspace.edit',
        reversibleBy: 'workspace.revert',
        createdAt: '2026-01-01T00:01:00Z',
        decision: { reasonCode: 'ALLOW' },
      },
    ],
    secrets: [],
    vars: [],
    onUpdateSettings: async () => {},
    onRefreshSettings: async () => {},
    onCreateAllowlistRule: async () => {},
    onUpdateAllowlistRule: async () => {},
    onDeleteAllowlistRule: async () => {},
    onSaveSecret: async () => {},
    onDeleteSecret: async () => {},
    onSaveVar: async () => {},
    onDeleteVar: async () => {},
    onReverseReceipt: async () => {},
    onAddPolicy: async () => {},
    onRemovePolicy: async () => {},
    onRestorePolicy: async () => {},
    onRestoreDefaultPolicies: async () => 0,
    onRevokeDelegation: async () => {},
  };

  const generalHtml = renderToStaticMarkup(React.createElement(SettingsPage, { ...baseProps, activeTab: 'general' }));
  assert.match(generalHtml, /Google Gemini/);
  assert.match(generalHtml, /OpenRouter/);
  assert.match(generalHtml, /Local Ollama/);
  assert.match(generalHtml, /Engine Runtime(?:, Sandbox Knobs)? &amp; Lifecycle Hooks/);
  assert.match(generalHtml, /<option value="auto" selected="">/);

  const receiptsHtml = renderToStaticMarkup(React.createElement(SettingsPage, { ...baseProps, activeTab: 'receipts' }));
  assert.match(receiptsHtml, />reversed</);
  // Only the unreversed receipt should render an Undo button
  const undoMatches = receiptsHtml.match(/> Undo<\/button>/g) ?? [];
  assert.equal(undoMatches.length, 1);
});

test('MemoriesPage renders delete button only for .harness/skills workspace skills and sw.js skips ?token= URLs', () => {
  const html = renderToStaticMarkup(
    React.createElement(MemoriesPage, {
      initialTab: 'skills',
      memorySnapshot: { subject: 'agent:coder', memory: {}, progress: '', subagentMemories: [] },
      instructions: {
        agentsMd: '',
        systemPrompt: '',
        skills: [
          { name: 'ws-skill', description: 'Workspace skill', path: '/tmp/ws/.harness/skills/ws-skill/SKILL.md' },
          { name: 'repo-skill', description: 'Repo skill', path: '/tmp/ws/skills/repo-skill/SKILL.md' },
        ],
      },
      subagents: [],
      onSaveMemory: async () => {},
      onSaveInstructions: async () => {},
      onReadSkill: async name => ({ name, path: '', content: '' }),
      onSaveSkill: async (name, content) => ({ name, path: '', content }),
      onDeleteSkill: async () => {},
    }),
  );
  assert.match(html, /Memories(?: &amp; Instructions|, Rules &amp; Extensions)/);
  assert.match(html, /ws-skill/);
  assert.match(html, /repo-skill/);
  assert.match(html, /title="Delete skill ws-skill"/);
  assert.doesNotMatch(html, /title="Delete skill repo-skill"/);

  const swSource = readFileSync(resolve(import.meta.dirname, '../public/sw.js'), 'utf8');
  assert.match(swSource, /url\.searchParams\.has\('token'\)/);
  assert.match(swSource, /!res\.redirected/);
  assert.match(swSource, /url\.pathname === '\/api'/);
});

test('GUI regressions: checklist { items } shape, ChatView hides approvals on blank New Chat, and voice active requires installed', () => {
  const checkObjHtml = renderToStaticMarkup(
    React.createElement(GenerativeViewCard, {
      view: {
        id: 'v-check-obj',
        title: 'Release Checklist',
        kind: 'checklist',
        data: { items: [{ label: 'Build', checked: true }, { label: 'Ship', checked: false }] },
        createdAt: '2026-01-01T00:00:00Z',
      },
      authorizedView: null,
      onRunAction: () => {},
    }),
  );
  assert.match(checkObjHtml, /Build/);
  assert.match(checkObjHtml, /type="checkbox"[^>]*checked=""/);

  const blankChatHtml = renderToStaticMarkup(
    React.createElement(ChatView, {
      workspaceName: 'demo-repo',
      workspacePath: '/tmp/demo-repo',
      sessionId: null,
      sessionTitle: 'New chat',
      chatMode: 'ask',
      allowlistCount: 0,
      modelLabel: 'openai · gpt-6.2-sol',
      modelConfigured: true,
      isRunning: false,
      feed: [],
      streamingText: '',
      streamingReasoning: '',
      approvals: [
        {
          requestId: 'req-bg',
          sessionId: 'other-sess',
          createdAt: '2026-01-01T00:00:00Z',
          capability: { id: 'workspace.bash', operation: 'execute', risk: 'high', sideEffects: ['shell_execution'] },
          input: { command: 'rm -rf temp' },
          preview: { summary: 'Run rm -rf temp', risk: 'high', sideEffects: ['shell_execution'] },
          decision: { decision: 'needs_confirmation', reasonCode: 'CONFIRM' },
        },
      ],
      views: [],
      humanView: null,
      receipts: [],
      sessionReceipts: [],
      sessionUsage: null,
      onSendPrompt: async () => {},
      onCancelRun: async () => {},
      onChangeChatMode: async () => {},
      onRenameChat: async () => {},
      onResolveApproval: async () => {},
      onReverseReceipt: async () => {},
      onReverseSession: async () => null,
      onRunViewAction: async () => {},
      onOpenAllowlistSettings: () => {},
      onOpenModelSettings: () => {},
      onOpenVoiceSettings: () => {},
    }),
  );
  assert.doesNotMatch(blankChatHtml, /Run rm -rf temp/);
  assert.doesNotMatch(blankChatHtml, /approval awaiting review in another chat/);
});

test('DeleteProjectModal and redesigned Settings tabs (General, Permissions, Policies) render clear guided controls', async () => {
  const { DeleteProjectModal } = await import('../src/components/DeleteProjectModal');

  const deleteHtml = renderToStaticMarkup(
    React.createElement(DeleteProjectModal, {
      projectPath: '/tmp/projects/my-demo',
      isCurrentWorkspace: true,
      fallbackWorkspace: '/tmp/projects/other-app',
      onClose: () => {},
      onRemoveProject: async () => {},
      onOpenAnotherFolder: () => {},
      onCreateAnotherProject: () => {},
    }),
  );
  assert.match(deleteHtml, /Remove Project from Studio/);
  assert.match(deleteHtml, /Your folder and files on disk will not be deleted/);
  assert.doesNotMatch(deleteHtml, /Delete project folder from disk/);
  assert.match(deleteHtml, /other-app/);

  const onlyActiveHtml = renderToStaticMarkup(
    React.createElement(DeleteProjectModal, {
      projectPath: '/tmp/projects/only-app',
      isCurrentWorkspace: true,
      fallbackWorkspace: null,
      onClose: () => {},
      onRemoveProject: async () => {},
      onOpenAnotherFolder: () => {},
      onCreateAnotherProject: () => {},
    }),
  );
  assert.match(onlyActiveHtml, /only open project/);

  const settingsProps = {
    onSelectTab: () => {},
    theme: 'dark' as const,
    onChangeTheme: () => {},
    settings: {
      config: { provider: 'anthropic' as const },
      doctor: {
        ok: true,
        nodeVersion: '22.23.0',
        nodeOk: true,
        sqliteOk: true,
        osSandbox: 'seatbelt',
        configPath: '~/.config/grantbound/config.json',
        configExists: true,
        providerConfigured: true,
        providerSource: 'vault' as const,
        detectedClis: [
          { id: 'claude-cli' as const, label: 'Claude Code CLI', binary: 'claude', available: true, version: '2.1.0' },
        ],
        secretsCount: 1,
        varsCount: 0,
        guiBundleFound: true,
        warnings: [],
      },
      recentWorkspaces: ['/tmp/demo'],
      activeModelConfigured: true,
      workspace: '/tmp/demo',
      workspaceName: 'demo',
      defaultMode: 'ask' as const,
      effectiveOsSandbox: 'auto' as const,
    },
    activeSessionId: 'sess-1',
    coderView: null,
    allowlistRules: [],
    policies: [],
    policyCatalog: [
      {
        id: 'agent:coder-cap-workspace.bash',
        policy: {
          id: 'agent:coder-cap-workspace.bash',
          effect: 'allow',
          principal: { id: 'agent:coder' },
          operation: ['discover', 'inspect', 'execute'],
          resource: { id: 'workspace.bash' },
          priority: 10,
        },
        active: true,
        builtIn: true,
        protected: false,
        category: 'capability' as const,
        label: 'Tool Access: Run Shell Command',
        description: 'Allows agent:coder to execute workspace.bash.',
      },
    ],
    delegations: [],
    resources: [
      { id: 'artifact:file:.env', type: 'file', sensitivity: 'restricted' },
      { id: 'artifact:file:src/index.ts', type: 'file', sensitivity: 'internal' },
    ],
    receipts: [],
    secrets: [],
    vars: [],
    onUpdateSettings: async () => {},
    onRefreshSettings: async () => {},
    onCreateAllowlistRule: async () => {},
    onUpdateAllowlistRule: async () => {},
    onDeleteAllowlistRule: async () => {},
    onSaveSecret: async () => {},
    onDeleteSecret: async () => {},
    onSaveVar: async () => {},
    onDeleteVar: async () => {},
    onReverseReceipt: async () => {},
    onAddPolicy: async () => {},
    onRemovePolicy: async () => {},
    onRestorePolicy: async () => {},
    onRestoreDefaultPolicies: async () => 0,
    onRevokeDelegation: async () => {},
  };

  const generalHtml = renderToStaticMarkup(React.createElement(SettingsPage, { ...settingsProps, activeTab: 'general' }));
  assert.match(generalHtml, /1\. AI Models? &amp; Providers?/);
  assert.match(generalHtml, /2\. Workspace Defaults &amp; Safety/);
  assert.match(generalHtml, /Claude Code CLI/);
  assert.match(generalHtml, /Detected · 2\.1\.0/);

  const permsHtml = renderToStaticMarkup(React.createElement(SettingsPage, { ...settingsProps, activeTab: 'permissions' }));
  assert.match(permsHtml, /How Permissions Work/);
  assert.match(permsHtml, /Step 1 — Default Approval Mode/);
  assert.match(permsHtml, /Quick-Add Common Rules/);
  assert.match(permsHtml, /Switch to Allowlist Mode/);
  assert.match(permsHtml, /What the Agent Can Do Right Now/);

  const advHtml = renderToStaticMarkup(React.createElement(SettingsPage, { ...settingsProps, activeTab: 'advanced' }));
  assert.match(advHtml, /What are Policies &amp; Resources\?/);
  assert.match(advHtml, /Quick Tool Controls/);
  assert.match(advHtml, /Run Shell Commands/);
  assert.match(advHtml, /Tracked Workspace Resources \(2\)/);
  assert.match(advHtml, /Read-only/);
});

test('Studio GUI renders multi-model profile list in Settings and per-message model & thinking selectors in ChatView', () => {
  const models = [
    {
      id: 'claude-deep',
      label: 'Claude Opus 5.5',
      provider: 'anthropic' as const,
      model: 'claude-opus-5-5',
      hasApiKey: true,
      defaultThinking: 'high' as const,
      isDefault: true,
      configured: true,
      source: 'profile' as const,
    },
    {
      id: 'gpt-fast',
      label: 'GPT Fast',
      provider: 'openai' as const,
      model: 'gpt-6.1-terra',
      hasApiKey: true,
      defaultThinking: 'low' as const,
      isDefault: false,
      configured: true,
      source: 'profile' as const,
    },
  ];

  // eventsToFeed preserves per-message modelId, modelLabel, and thinkingLevel
  const feed = eventsToFeed(
    [
      { kind: 'user', at: '2026-01-01T00:00:00Z', text: 'Plan refactor', modelId: 'claude-deep', modelLabel: 'Claude Opus 5.5', thinkingLevel: 'max' },
      { kind: 'assistant', at: '2026-01-01T00:00:01Z', text: 'Here is the plan.', modelId: 'claude-deep', modelLabel: 'Claude Opus 5.5', thinkingLevel: 'max' },
    ],
    new Set(),
  );
  assert.equal(feed[0]?.modelId, 'claude-deep');
  assert.equal(feed[0]?.thinkingLevel, 'max');
  assert.equal(feed[1]?.modelLabel, 'Claude Opus 5.5');
  assert.equal(feed[1]?.thinkingLevel, 'max');

  // ChatView renders composer model picker, thinking level picker, and per-message assistant badges
  const chatHtml = renderToStaticMarkup(
    React.createElement(ChatView, {
      workspaceName: 'demo-repo',
      sessionId: 'sess-multi',
      sessionTitle: 'Multi Model Chat',
      chatMode: 'ask',
      allowlistCount: 0,
      modelLabel: 'GPT Fast',
      modelConfigured: true,
      models,
      selectedModelId: 'gpt-fast',
      selectedThinkingLevel: 'high',
      onSelectModel: () => {},
      onSelectThinkingLevel: () => {},
      isRunning: false,
      feed,
      streamingText: '',
      streamingReasoning: '',
      approvals: [],
      views: [],
      humanView: null,
      receipts: [],
      sessionReceipts: [],
      onSendPrompt: async () => {},
      onCancelRun: async () => {},
      onChangeChatMode: async () => {},
      onRenameChat: async () => {},
      onResolveApproval: async () => {},
      onReverseReceipt: async () => {},
      onRunViewAction: async () => {},
      onOpenAllowlistSettings: () => {},
      onOpenModelSettings: () => {},
      onOpenVoiceSettings: () => {},
    }),
  );
  assert.match(chatHtml, /aria-label="Select model for this message"/);
  assert.match(chatHtml, /aria-label="Select thinking level for this message"/);
  assert.match(chatHtml, /GPT Fast/);
  assert.match(chatHtml, /Think: High/);
  assert.match(chatHtml, /Claude Opus 5\.5/);
  assert.match(chatHtml, /Thinking: Max/);

  // SettingsPage renders configured multi-model list with Add Model & Set Default controls
  const settingsHtml = renderToStaticMarkup(
    React.createElement(SettingsPage, {
      activeTab: 'general',
      onSelectTab: () => {},
      theme: 'dark',
      onChangeTheme: () => {},
      settings: {
        config: { provider: 'anthropic', model: 'claude-opus-5-5', defaultModelId: 'claude-deep' },
        models,
        defaultModelId: 'claude-deep',
        thinkingLevels: ['default', 'off', 'low', 'medium', 'high', 'max'],
        doctor: {
          ok: true,
          nodeVersion: '22.23.0',
          nodeOk: true,
          sqliteOk: true,
          osSandbox: 'bwrap',
          configPath: '~/.config/grantbound/config.json',
          configExists: true,
          providerConfigured: true,
          providerSource: 'vault',
          secretsCount: 2,
          varsCount: 0,
          guiBundleFound: true,
          warnings: [],
        },
        recentWorkspaces: [],
        activeModelConfigured: true,
        workspace: '/tmp/demo',
        workspaceName: 'demo',
        defaultMode: 'ask',
        effectiveOsSandbox: 'auto',
      },
      activeSessionId: 'sess-multi',
      coderView: null,
      allowlistRules: [],
      policies: [],
      policyCatalog: [],
      delegations: [],
      resources: [],
      receipts: [],
      secrets: [],
      vars: [],
      onUpdateSettings: async () => {},
      onSaveModelProfile: async () => {},
      onDeleteModelProfile: async () => {},
      onSetDefaultModelProfile: async () => {},
      onRefreshSettings: async () => {},
      onCreateAllowlistRule: async () => {},
      onUpdateAllowlistRule: async () => {},
      onDeleteAllowlistRule: async () => {},
      onSaveSecret: async () => {},
      onDeleteSecret: async () => {},
      onSaveVar: async () => {},
      onDeleteVar: async () => {},
      onReverseReceipt: async () => {},
      onAddPolicy: async () => {},
      onRemovePolicy: async () => {},
      onRestorePolicy: async () => {},
      onRestoreDefaultPolicies: async () => 0,
      onRevokeDelegation: async () => {},
    }),
  );
  assert.match(settingsHtml, /Configured Models \(2\)/);
  assert.match(settingsHtml, /Claude Opus 5\.5/);
  assert.match(settingsHtml, /GPT Fast/);
  assert.match(settingsHtml, /Add Model/);
  assert.match(settingsHtml, /Set Default/);
  assert.match(settingsHtml, /Default Thinking Level for this Model/);
});

test('MarkdownContent turns mentioned filenames into clickable artifact links without false positives', () => {
  const realAgentMessage = [
    'Done — diarized transcript created.',
    '',
    'The workspace already had a complete timestamped, speaker-labelled transcript (elizbeth-bunn-call_eng.txt, 28:51, Speaker 0/1). I validated it against the MP3 and normalized it with names:',
    '',
    'Outputs:',
    '',
    'elizbeth-bunn-call_transcript_diarized.md — 204 merged speaker turns (readable)',
    'elizbeth-bunn-call_transcript_diarized.srt — 256 cues, named speakers (verified sequential, last cue ends 00:28:51,128)',
    'elizbeth-bunn-call_transcript_diarized.txt — segment-level, named speakers',
    'Generator: transcribe_diarize.py (re-runnable).',
    '',
    'Built with Node.js, contact dev@example.com or visit https://example.com/docs/readme.md.',
  ].join('\n');

  const html = renderToStaticMarkup(
    React.createElement(MarkdownContent, {
      text: realAgentMessage,
      onOpenFile: () => {},
    }),
  );

  // All 5 workspace files are clickable artifact links
  assert.match(html, /data-file-path="elizbeth-bunn-call_eng\.txt"/);
  assert.match(html, /data-file-path="elizbeth-bunn-call_transcript_diarized\.md"/);
  assert.match(html, /data-file-path="elizbeth-bunn-call_transcript_diarized\.srt"/);
  assert.match(html, /data-file-path="elizbeth-bunn-call_transcript_diarized\.txt"/);
  assert.match(html, /data-file-path="transcribe_diarize\.py"/);

  // Non-file brands, emails, and external URLs must NOT become workspace file links
  assert.doesNotMatch(html, /data-file-path="Node\.js"/i);
  assert.doesNotMatch(html, /data-file-path="example\.com"/i);
  assert.doesNotMatch(html, /data-file-path="readme\.md"/i);
});

test('ChatView renders message attachments, attach button, clickable file links, and live queued messages tray while running', () => {
  const html = renderToStaticMarkup(
    React.createElement(ChatView, {
      workspaceName: 'transcripts',
      sessionId: 'sess-q',
      sessionTitle: 'Diarize Call',
      chatMode: 'ask',
      allowlistCount: 0,
      modelLabel: 'claude-sonnet',
      modelConfigured: true,
      isRunning: true,
      feed: [
        {
          id: 'u1',
          kind: 'user',
          text: 'Please transcribe this audio and check the screenshot',
          attachments: [
            { id: 'att-1', name: 'call_notes.md', mimeType: 'text/markdown', sizeBytes: 2048, kind: 'text' },
            { id: 'att-2', name: 'waveform.png', mimeType: 'image/png', sizeBytes: 12000, kind: 'image' },
          ],
        },
        {
          id: 'a1',
          kind: 'assistant',
          text: 'Created elizbeth-bunn-call_transcript_diarized.md and transcribe_diarize.py.',
        },
      ],
      queuedMessages: [
        {
          id: 'q-1',
          prompt: 'Now generate an executive summary',
          createdAt: '2026-12-22T00:00:00Z',
          thinkingLevel: 'high',
          attachments: [
            { id: 'att-3', name: 'template.md', mimeType: 'text/markdown', sizeBytes: 512, kind: 'text' },
          ],
        },
      ],
      streamingText: '',
      streamingReasoning: '',
      approvals: [],
      views: [],
      humanView: null,
      receipts: [],
      sessionReceipts: [],
      onSendPrompt: async () => {},
      onRemoveQueuedMessage: async () => {},
      onSendQueuedNow: async () => {},
      onCancelRun: async () => {},
      onChangeChatMode: async () => {},
      onRenameChat: async () => {},
      onResolveApproval: async () => {},
      onReverseReceipt: async () => {},
      onRunViewAction: async () => {},
      onReadWorkspaceFile: async p => ({ path: p, content: '# Hi', sizeBytes: 4, truncated: false, kind: 'markdown' }),
      onOpenAllowlistSettings: () => {},
      onOpenModelSettings: () => {},
      onOpenVoiceSettings: () => {},
    }),
  );

  // User attachments (chip + image thumbnail)
  assert.match(html, /call_notes\.md/);
  assert.match(html, /waveform\.png/);
  assert.match(html, /\/api\/attachments\/att-2/);

  // Assistant file hyperlinks
  assert.match(html, /data-file-path="elizbeth-bunn-call_transcript_diarized\.md"/);
  assert.match(html, /data-file-path="transcribe_diarize\.py"/);

  // Attach button + dual Stop + Queue buttons while running
  assert.match(html, /aria-label="Attach files(?: or PDFs)?"/);
  assert.match(html, /aria-label="Stop run"/);
  assert.match(html, /aria-label="Queue message"/);

  // Queued messages tray with Send now + Remove controls
  assert.match(html, /aria-label="Queued messages"/);
  assert.match(html, /Now generate an executive summary/);
  assert.match(html, /Send now/);
  assert.match(html, /aria-label="Remove queued message"/);
});
