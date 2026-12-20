import { AGENTS_MD_BYTE_BUDGET, KEEP_LAST_FULL_OBSERVATIONS } from './constants.js';
import { skillCatalogText, type HarnessState } from './harness-state.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** Model chain-of-thought reasoning preserved across tool-call turns (e.g. DeepSeek/GLM/Qwen reasoning_content). */
  reasoningContent?: string;
  toolCallId?: string;
  toolCalls?: ToolCall[];
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
  /** Provider-specific metadata (e.g. Gemini `extra_content.google.thought_signature`) preserved verbatim across turns. */
  extraContent?: Record<string, unknown>;
}

function formatMemoryPreview(memory: unknown): string {
  if (!memory || typeof memory !== 'object') return '';
  const entries = Object.entries(memory as Record<string, unknown>).filter(([k]) => k !== '_deprecated');
  if (entries.length === 0) return '';
  const sorted = Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)));
  const serialized = JSON.stringify(sorted, null, 2);
  return serialized.length <= 4000
    ? serialized
    : `${serialized.slice(0, 4000)}\n[memory truncated; call harness.memory.read for full state]`;
}

function isScaffoldProgress(progress: string): boolean {
  const trimmed = progress.trim();
  if (!trimmed) return true;
  return trimmed.includes('No sessions yet.') && trimmed.includes('leftover scaffold');
}

export function buildSystemPrompt(
  state: HarnessState,
  workspaceRoot: string,
  goal?: string,
  options?: { isSubagent?: boolean },
): string {
  const isSubagent = Boolean(options?.isSubagent);
  const agents = state.agentsMd.trim().length > 0
    ? (state.agentsMd.length <= AGENTS_MD_BYTE_BUDGET
        ? state.agentsMd
        : `${state.agentsMd.slice(0, AGENTS_MD_BYTE_BUDGET)}\n\n[AGENTS.md truncated; read the file for the rest]`)
    : '';
  const progressPreview = isScaffoldProgress(state.progress) ? '' : state.progress.trim().slice(0, 2000);
  const memoryPreview = formatMemoryPreview(state.memory);
  const sections = [
    state.prompt.trim() || 'You are a coding agent.',
    '',
    '## Workspace',
    `${workspaceRoot} (${process.platform}, Node ${process.version})`,
  ];
  if (agents) {
    sections.push('', '## AGENTS.md', agents);
  }
  if (state.skills.length > 0) {
    sections.push('', '## Skills (name and description only; call harness.skill.read to load a body)', skillCatalogText(state.skills));
  }
  if (!isSubagent && state.subagents.length > 0) {
    sections.push('', '## Sub-agent specs', skillCatalogText(state.subagents));
  }
  sections.push(
    '',
    '## Tool rules',
    'Use workspace.* tools for files and commands. Prefer workspace.edit for surgical changes; use workspace.write when rewriting a whole file.',
    'Batch independent read/search/edit tool calls in the same turn to minimize round-trips. Do not re-read files you just wrote or already have in context.',
    'Do not invoke `npx` for uninstalled packages or write duplicate throwaway scripts to test trivial single-file edits; when a workspace has tests, run them and do not claim tests pass unless you ran them and saw them succeed.',
    'Large outputs may be truncated to `.harness/artifacts/<name>.txt`; call `harness.artifact.read` if needed.',
  );
  if (isSubagent) {
    sections.push('You are a focused specialist subagent. Work ONLY inside your assigned files/directory, verify your assigned test command once, and return a concise 2-5 line summary of exact root causes and changes.');
  } else {
    sections.push(
      '',
      '## Subagents',
      'You can create reusable subagents with `harness.subagent.create` or spawn specialists in 1 step via `harness.subagent.run` (pass inline `prompt` and `allow`; multiple `harness.subagent.run` calls for distinct names in the same turn run in parallel). Do not nest `harness subagent run` inside workspace.bash.',
      'Use a SINGLE parallel wave of subagents when optimal: when the task spans 3+ independent directories/services/packages with separate tests or audits (so each worker keeps a small focused context, fixes/verifies its own directory concurrently, and returns a concise summary), or when the user requests subagents or an isolated review. Do NOT read all services yourself first—inspect the top-level layout, spawn 1 worker per independent directory in parallel (with `allow` including `workspace.bash` if it needs to run its own tests), then run final verification and synthesize once. For small or tightly coupled single-app builds, work directly in one cache-warm context.',
    );
  }
  if (memoryPreview) {
    sections.push('', '## Memory (persisted)', memoryPreview);
  }
  if (progressPreview) {
    sections.push('', '## Progress (prefix)', progressPreview);
  }
  if (goal && goal.trim()) {
    sections.push('', '## Goal', goal);
  }
  return sections.join('\n');
}

export function maskObservations(messages: ChatMessage[], keepLast = KEEP_LAST_FULL_OBSERVATIONS): ChatMessage[] {
  const toolIndexes: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === 'tool') toolIndexes.push(i);
  }
  const keep = new Set(toolIndexes.slice(-keepLast));
  return messages.map((message, index) => {
    if (message.role !== 'tool' || keep.has(index)) return message;
    const lines = message.content.split('\n').length;
    return { ...message, content: `Old tool output: (${lines} lines omitted)` };
  });
}
