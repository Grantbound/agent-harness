import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSystemPrompt, maskObservations, type ChatMessage } from '../src/context.js';
import type { HarnessState } from '../src/harness-state.js';

const state: HarnessState = {
  prompt: 'You are a coding agent.',
  progress: 'Did nothing yet.',
  memory: {},
  featureList: [],
  skills: [{ name: 'git', description: 'Commit hygiene', path: 'x' }],
  subagents: [],
  agentsMd: 'Keep tests green.',
};

test('system prompt includes skill names without bodies', () => {
  const prompt = buildSystemPrompt(state, '/tmp/ws', 'fix tests');
  assert.match(prompt, /git: Commit hygiene/);
  assert.match(prompt, /Keep tests green/);
  assert.match(prompt, /fix tests/);
});

test('observation masking keeps only the last N tool results', () => {
  const messages: ChatMessage[] = [
    { role: 'system', content: 's' },
    { role: 'user', content: 'u' },
    { role: 'assistant', content: 'a1', toolCalls: [{ id: '1', name: 'workspace.read', arguments: '{}' }] },
    { role: 'tool', content: 'A'.repeat(100), toolCallId: '1' },
    { role: 'assistant', content: 'a2', toolCalls: [{ id: '2', name: 'workspace.read', arguments: '{}' }] },
    { role: 'tool', content: 'B'.repeat(100), toolCallId: '2' },
    { role: 'assistant', content: 'a3', toolCalls: [{ id: '3', name: 'workspace.read', arguments: '{}' }] },
    { role: 'tool', content: 'C'.repeat(100), toolCallId: '3' },
  ];
  const masked = maskObservations(messages, 1);
  const tools = masked.filter(item => item.role === 'tool');
  assert.equal(tools[0]?.content.includes('omitted'), true);
  assert.equal(tools[1]?.content.includes('omitted'), true);
  assert.equal(tools[2]?.content, 'C'.repeat(100));
});

test('progress preview slices newest tail and subagent catalog is capped', () => {
  const oldProgress = `OLD_ENTRY_BEGIN\n${'x'.repeat(2500)}\nNEWEST_MILESTONE_END`;
  const manySubagents = Array.from({ length: 20 }, (_, i) => ({
    name: `worker-${i}`,
    description: `Specialist worker number ${i} handling independent package directory ${i} with full verification.`,
    path: `/tmp/ws/.harness/agents/worker-${i}/prompt.md`,
  }));
  const prompt = buildSystemPrompt(
    { ...state, progress: oldProgress, subagents: manySubagents },
    '/tmp/ws',
  );
  assert.match(prompt, /## Progress \(recent\)/);
  assert.match(prompt, /NEWEST_MILESTONE_END/);
  assert.equal(prompt.includes('OLD_ENTRY_BEGIN'), false);
  assert.match(prompt, /sub-agent catalog truncated; 20 total saved/);

  const subPrompt = buildSystemPrompt(
    { ...state, agentsMd: 'A'.repeat(4000), subagents: manySubagents },
    '/tmp/ws',
    'sub goal',
    { isSubagent: true },
  );
  assert.equal(subPrompt.includes('## Skills'), false);
  assert.equal(subPrompt.includes('## Sub-agent specs'), false);
  assert.match(subPrompt, /AGENTS\.md truncated/);
});

test('maskObservations preserves small tool outputs when minCharsToMask is set', () => {
  const messages: ChatMessage[] = [
    { role: 'system', content: 's' },
    { role: 'user', content: 'u' },
    { role: 'tool', content: 'export { Foo } from "./foo.mjs";', toolCallId: 'small' },
    { role: 'tool', content: 'L'.repeat(1200), toolCallId: 'large' },
    { role: 'tool', content: 'latest output', toolCallId: 'last' },
  ];
  const masked = maskObservations(messages, 1, 400);
  const tools = masked.filter(m => m.role === 'tool');
  assert.equal(tools[0]?.content, 'export { Foo } from "./foo.mjs";');
  assert.match(tools[1]?.content ?? '', /omitted/);
  assert.equal(tools[2]?.content, 'latest output');
});

test('system prompt orders static rules before dynamic workspace/AGENTS/progress sections', () => {
  const prompt = buildSystemPrompt(state, '/tmp/ws', 'implement feature');
  const rulesIdx = prompt.indexOf('## Tool rules');
  const workspaceIdx = prompt.indexOf('## Workspace');
  const agentsIdx = prompt.indexOf('## AGENTS.md');
  const progressIdx = prompt.indexOf('## Progress');
  const goalIdx = prompt.indexOf('## Goal');
  assert.ok(rulesIdx >= 0 && workspaceIdx > rulesIdx, 'Tool rules should precede Workspace');
  assert.ok(agentsIdx > workspaceIdx, 'AGENTS.md should follow Workspace');
  assert.ok(progressIdx > agentsIdx, 'Progress should follow AGENTS.md');
  assert.ok(goalIdx > progressIdx, 'Goal should follow Progress');

  const subPrompt = buildSystemPrompt(state, '/tmp/ws', 'sub goal', { isSubagent: true });
  assert.match(subPrompt, /Emit ALL new-file `workspace\.write` calls for your directory in a SINGLE turn/i);
});


