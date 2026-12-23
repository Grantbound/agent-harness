import type {
  AllowlistRuleDto,
  ApprovalMode,
  CompactionResultDto,
  ConditionalRuleDto,
  FeedItem,
  ForkSessionAtResultDto,
  MessageAttachmentDto,
  PendingApproval,
  RewindSessionResultDto,
  SessionEventDto,
  SessionUsageRecordDto,
  SideQuestionResultDto,
  SubagentHierarchyNodeDto,
  SubagentRunDto,
  SubagentTranscriptDto,
  ThinkingLevel,
  WorkspaceFileTreeNodeDto,
  WorkspaceTrustDto,
  WorkspaceUsageSummaryDto,
} from './types';
import type { AskUserAnswers, PendingAskUser } from './components/AskUserModal';
import type {
  AutomationRecordDto,
  AutomationRunRecordDto,
  CreateAutomationPayload,
  UpdateAutomationPayload,
} from './components/AutomationsPage';
import type { BrowserSessionStateDto, LocalPreviewTargetDto } from './components/BrowserPreviewPane';
import type { SessionSearchHit } from './components/CommandPalette';
import type { CodeDiagnostic } from './components/FileTreeEditor';
import type {
  PlanComment,
  PlanStatus,
  SessionPlan,
  SessionStepsState,
  SwarmMessage,
  SwarmTask,
  SwarmTaskStatus,
} from './components/PlanStepsPane';
import type {
  GitBranchInfo,
  GitDiffScope,
  GitStatusDetailed,
  GitWorktreeInfo,
  ParsedFileDiff,
} from './components/ReviewDiffPane';
import type {
  BackgroundTaskDto,
  BackgroundTaskOutputDto,
  TerminalSessionDto,
} from './components/TerminalPane';

export function safeHttpUrl(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  return fetch(input, { ...init, credentials: 'same-origin' });
}

export async function apiJson<T>(input: string, init: RequestInit = {}): Promise<T> {
  const res = await apiFetch(input, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = typeof (data as { error?: unknown }).error === 'string'
      ? (data as { error: string }).error
      : `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return data as T;
}

function jsonPost(body?: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  };
}

function jsonPut(body: unknown): RequestInit {
  return {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function jsonPatch(body: unknown): RequestInit {
  return {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

const CAPABILITY_LABELS: Record<string, string> = {
  'workspace.read': 'Read file',
  'workspace.write': 'Write file',
  'workspace.edit': 'Edit file',
  'workspace.revert': 'Revert file change',
  'workspace.list': 'List directory',
  'workspace.glob': 'Find files',
  'workspace.grep': 'Search code',
  'workspace.git_status': 'Git status',
  'workspace.git_diff': 'Git diff',
  'workspace.git_log': 'Git log',
  'workspace.bash': 'Run shell command',
  'workspace.exec': 'Execute script',
  'workspace.terminal_open': 'Open persistent terminal / REPL',
  'workspace.terminal_write': 'Write to terminal / REPL',
  'workspace.terminal_read': 'Read terminal output',
  'workspace.terminal_list': 'List persistent terminals',
  'workspace.terminal_close': 'Close persistent terminal',
  'workspace.ask_user': 'Ask user question',
  'web.fetch': 'Fetch web page',
  'web.search': 'Search web',
  'browser.navigate': 'Browser navigate',
  'browser.click': 'Browser click',
  'browser.type': 'Browser type',
  'browser.screenshot': 'Browser screenshot',
  'harness.plan.write': 'Write plan',
  'harness.steps.update': 'Update steps',
  'harness.swarm.post': 'Post to swarm board',
  'harness.swarm.read': 'Read swarm board',
  'harness.subagent.create': 'Create subagent',
  'harness.subagent.run': 'Run subagent',
  'harness.subagent.status': 'Check subagent',
  'harness.subagent.cancel': 'Cancel subagent',
  'harness.memory.append_progress': 'Append progress note',
  'harness.memory.write': 'Save memory',
  'harness.memory.write_json': 'Save memory',
  'harness.view.emit': 'Render interactive view',
  'harness.audit.query': 'Query audit trail',
};

export function formatCapabilityLabel(id: string): string {
  if (CAPABILITY_LABELS[id]) return CAPABILITY_LABELS[id];
  const parts = id.split('.');
  if (parts.length >= 2) {
    return `${parts[0]} · ${parts.slice(1).join(' ')}`;
  }
  return id;
}

export function describeAllowlistRule(rule: AllowlistRuleDto): string {
  const base = formatCapabilityLabel(rule.capabilityId);
  const clauses: string[] = [];
  if (rule.commandPrefix) clauses.push(`command starts with "${rule.commandPrefix}"`);
  if (rule.pathPrefix) clauses.push(`path starts with "${rule.pathPrefix}"`);
  if (clauses.length === 0) return `Always allow ${base}`;
  return `Always allow ${base} when ${clauses.join(' and ')}`;
}

const UNSAFE_SINGLE_TOKEN_COMMAND_PREFIXES = new Set([
  'bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'cmd', 'powershell', 'pwsh',
  'python', 'python3', 'node', 'deno', 'bun', 'ruby', 'perl', 'php', 'lua',
  'npx', 'uvx', 'pipx', 'find', 'xargs', 'env', 'sudo', 'su', 'doas',
  'curl', 'wget', 'nc', 'ncat', 'socat', 'ssh', 'scp', 'rsync', 'tar', 'awk', 'sed',
  'git', 'npm', 'pnpm', 'yarn', 'docker', 'kubectl', 'cargo',
]);

export function isUnsafeSingleTokenCommandPrefix(prefix: string): boolean {
  const clean = prefix.trim();
  if (!clean) return true;
  const tokens = clean.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const firstBase = tokens[0]!.replace(/^.*[/\\]/, '').replace(/\.exe$/i, '').toLowerCase();
  return tokens.length === 1 && UNSAFE_SINGLE_TOKEN_COMMAND_PREFIXES.has(firstBase);
}

export function suggestCommandPrefix(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) return '';
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return '';
  if (tokens.length === 1) return tokens[0]!;
  const firstBase = tokens[0]!.replace(/^.*[/\\]/, '').replace(/\.exe$/i, '').toLowerCase();
  if (firstBase === 'go' || UNSAFE_SINGLE_TOKEN_COMMAND_PREFIXES.has(firstBase)) {
    return `${tokens[0]} ${tokens[1]}`;
  }
  return tokens[0]!;
}

export function summarizeToolAction(name: string, rawArgs?: string): string {
  const label = formatCapabilityLabel(name);
  if (!rawArgs) return label;
  try {
    const parsed = JSON.parse(rawArgs) as Record<string, unknown>;
    if (typeof parsed.url === 'string' && parsed.url) {
      const u = parsed.url.length > 64 ? `${parsed.url.slice(0, 64)}…` : parsed.url;
      return `${label} ${u}`;
    }
    if (typeof parsed.query === 'string' && parsed.query) {
      const q = parsed.query.length > 64 ? `${parsed.query.slice(0, 64)}…` : parsed.query;
      return `${label} "${q}"`;
    }
    if (typeof parsed.path === 'string' && parsed.path) return `${label} ${parsed.path}`;
    if (typeof parsed.command === 'string' && parsed.command) {
      const cmd = parsed.command.length > 64 ? `${parsed.command.slice(0, 64)}…` : parsed.command;
      return `${label}: ${cmd}`;
    }
    if (typeof parsed.pattern === 'string' && parsed.pattern) return `${label} "${parsed.pattern}"`;
    if (typeof parsed.name === 'string' && parsed.name) return `${label} ${parsed.name}`;
    if (typeof parsed.runId === 'string' && parsed.runId) return `${label} ${parsed.runId}`;
  } catch {
    // ignore invalid JSON
  }
  return label;
}

export function formatRelativeTime(iso: string | undefined): string {
  if (!iso) return '';
  const ts = new Date(iso).getTime();
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function groupDateBucket(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const t = d.getTime();
  if (t >= startToday) return 'Today';
  if (t >= startToday - 86_400_000) return 'Yesterday';
  if (t >= startToday - 7 * 86_400_000) return 'Previous 7 days';
  return 'Earlier';
}

export function extractThinkBlocks(raw: string): { text: string; reasoning: string } {
  if (!raw) return { text: '', reasoning: '' };
  const thoughts: string[] = [];
  let text = raw.replace(/<think>([\s\S]*?)<\/think>/gi, (_m, inner: string) => {
    const clean = inner.trim();
    if (clean) thoughts.push(clean);
    return '';
  });
  const openIdx = text.toLowerCase().indexOf('<think>');
  if (openIdx !== -1) {
    const trailing = text.slice(openIdx + '<think>'.length).trim();
    if (trailing) thoughts.push(trailing);
    text = text.slice(0, openIdx);
  }
  const closeIdx = text.toLowerCase().lastIndexOf('</think>');
  if (closeIdx !== -1) {
    const preamble = text.slice(0, closeIdx).trim();
    if (preamble) thoughts.unshift(preamble);
    text = text.slice(closeIdx + '</think>'.length);
  }
  return {
    text: text.trim(),
    reasoning: thoughts.join('\n\n').trim(),
  };
}

export function formatTokenCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0';
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(Math.round(count));
}

export function formatUsdCost(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00';
  if (usd < 0.0001) return '<$0.0001';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function attachmentRawUrl(attachmentId: string, download = false): string {
  return `/api/attachments/${encodeURIComponent(attachmentId)}${download ? '?download=1' : ''}`;
}

export function workspaceRawUrl(relPath: string, options?: { download?: boolean; resolve?: boolean }): string {
  const params = new URLSearchParams({ path: relPath });
  if (options?.download) params.set('download', '1');
  if (options?.resolve) params.set('resolve', '1');
  return `/api/workspace/raw?${params.toString()}`;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

export async function uploadAttachmentFile(file: File): Promise<MessageAttachmentDto> {
  const dataBase64 = await readFileAsBase64(file);
  const res = await apiJson<{ attachment: MessageAttachmentDto }>('/api/attachments', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: file.name || 'attachment.bin',
      mimeType: file.type || undefined,
      dataBase64,
    }),
  });
  return res.attachment;
}

export function eventsToFeed(events: SessionEventDto[], reversibleReceiptIds: Set<string>): FeedItem[] {
  const out: FeedItem[] = [];
  events.forEach((ev, idx) => {
    if (ev.kind === 'user' && (ev.text || (ev.attachments && ev.attachments.length > 0))) {
      out.push({
        id: `ev-u-${idx}`,
        kind: 'user',
        text: ev.text ?? '',
        eventIndex: idx,
        ...(ev.attachments && ev.attachments.length > 0 ? { attachments: ev.attachments } : {}),
        at: ev.at,
        ...(ev.modelId ? { modelId: ev.modelId } : {}),
        ...(ev.modelLabel ? { modelLabel: ev.modelLabel } : {}),
        ...(ev.thinkingLevel ? { thinkingLevel: ev.thinkingLevel } : {}),
      });
    } else if (ev.kind === 'assistant' && ev.text) {
      const parsed = extractThinkBlocks(ev.text);
      if (parsed.text || parsed.reasoning) {
        out.push({
          id: `ev-a-${idx}`,
          kind: 'assistant',
          text: parsed.text,
          eventIndex: idx,
          ...(parsed.reasoning ? { reasoning: parsed.reasoning } : {}),
          ...(ev.modelId ? { modelId: ev.modelId } : {}),
          ...(ev.modelLabel ? { modelLabel: ev.modelLabel } : {}),
          ...(ev.thinkingLevel ? { thinkingLevel: ev.thinkingLevel } : {}),
          at: ev.at,
        });
      }
    } else if (ev.kind === 'compaction' && (ev.summary || ev.text)) {
      const countNote = ev.compactedCount ? ` (${ev.compactedCount} earlier turns compacted)` : '';
      out.push({
        id: `ev-c-${idx}`,
        kind: 'assistant',
        text: `**Context summary${countNote}**\n\n${ev.summary ?? ev.text ?? ''}`,
        eventIndex: idx,
        at: ev.at,
      });
    } else if (ev.kind === 'tool' && ev.name) {
      const argsStr = ev.input !== undefined ? JSON.stringify(ev.input, null, 2) : undefined;
      const subagentRunId = ev.name === 'harness.subagent.run' ? extractSubagentRunId(ev.observation) : undefined;
      out.push({
        id: `ev-t-${idx}-${ev.receiptId ?? idx}`,
        kind: 'tool',
        text: summarizeToolAction(ev.name, argsStr),
        eventIndex: idx,
        at: ev.at,
        toolName: ev.name,
        toolArgs: argsStr,
        toolOutput: ev.observation,
        toolStatus: ev.status === 'succeeded' ? 'succeeded' : ev.status === 'denied' ? 'denied' : 'failed',
        receiptId: ev.receiptId,
        reversible: Boolean(ev.receiptId && reversibleReceiptIds.has(ev.receiptId)),
        ...(subagentRunId ? { subagentRunId } : {}),
      });
    } else if (ev.kind === 'denied' && ev.name) {
      out.push({
        id: `ev-d-${idx}`,
        kind: 'tool',
        text: `${formatCapabilityLabel(ev.name)} denied (${ev.reason ?? 'blocked'})`,
        eventIndex: idx,
        at: ev.at,
        toolName: ev.name,
        toolStatus: 'denied',
      });
    }
  });
  return out;
}

export function extractSubagentRunId(rawOutput?: string): string | undefined {
  if (!rawOutput) return undefined;
  try {
    const parsed = JSON.parse(rawOutput) as Record<string, unknown>;
    if (typeof parsed.runId === 'string' && parsed.runId.trim()) return parsed.runId.trim();
  } catch {
    const m = rawOutput.match(/"runId"\s*:\s*"([^"]+)"/) ?? rawOutput.match(/runId:\s*(sub_[a-zA-Z0-9_-]+)/);
    if (m?.[1]) return m[1];
  }
  return undefined;
}

export interface SubagentLinkInfo {
  itemId: string;
  callId?: string;
  runId?: string;
  name: string;
  goal?: string;
  background?: boolean;
  toolStatus?: FeedItem['toolStatus'];
}

export function extractSubagentLinkInfo(item: FeedItem): SubagentLinkInfo {
  let name = '';
  let goal: string | undefined;
  let background: boolean | undefined;
  let runId = item.subagentRunId ?? extractSubagentRunId(item.toolOutput);
  if (item.toolArgs) {
    try {
      const parsed = JSON.parse(item.toolArgs) as Record<string, unknown>;
      if (typeof parsed.name === 'string' && parsed.name.trim()) name = parsed.name.trim();
      if (typeof parsed.goal === 'string' && parsed.goal.trim()) goal = parsed.goal.trim();
      if (typeof parsed.background === 'boolean') background = parsed.background;
    } catch {
      // ignore invalid JSON
    }
  }
  if (!name && item.text) {
    name = item.text.replace(/^Run subagent\s+/i, '').trim();
  }
  if (!runId && item.toolOutput) {
    runId = extractSubagentRunId(item.toolOutput);
  }
  if (item.toolOutput) {
    try {
      const outObj = JSON.parse(item.toolOutput) as Record<string, unknown>;
      if (typeof outObj.background === 'boolean') background = outObj.background;
      if (!name && typeof outObj.name === 'string' && outObj.name.trim()) name = outObj.name.trim();
    } catch {
      // ignore
    }
  }
  return {
    itemId: item.id,
    callId: item.callId,
    runId,
    name: name || 'subagent',
    goal,
    background,
    toolStatus: item.toolStatus,
  };
}

export type FeedSegment =
  | { kind: 'item'; id: string; item: FeedItem }
  | { kind: 'tool_group'; id: string; items: FeedItem[]; thoughts: string[] }
  | { kind: 'subagent_links'; id: string; links: SubagentLinkInfo[] };

function isSubagentRunFeedItem(item: FeedItem): boolean {
  return item.kind === 'tool' && item.toolName === 'harness.subagent.run';
}

function isReasoningOnlyAssistant(item: FeedItem): boolean {
  return item.kind === 'assistant' && !item.text.trim() && Boolean(item.reasoning?.trim());
}

export function groupFeedItems(feed: FeedItem[]): FeedSegment[] {
  const segments: FeedSegment[] = [];

  for (let i = 0; i < feed.length; i++) {
    const item = feed[i]!;

    if (isSubagentRunFeedItem(item)) {
      const link = extractSubagentLinkInfo(item);
      const prev = segments[segments.length - 1];
      if (prev && prev.kind === 'subagent_links') {
        prev.links.push(link);
      } else {
        segments.push({ kind: 'subagent_links', id: `sublinks-${item.id}`, links: [link] });
      }
      continue;
    }

    if (item.kind === 'tool') {
      const prev = segments[segments.length - 1];
      if (prev && prev.kind === 'tool_group') {
        prev.items.push(item);
      } else {
        segments.push({ kind: 'tool_group', id: `tgroup-${item.id}`, items: [item], thoughts: [] });
      }
      continue;
    }

    if (isReasoningOnlyAssistant(item)) {
      const prev = segments[segments.length - 1];
      const next = feed[i + 1];
      const nextIsTool = Boolean(next && next.kind === 'tool' && !isSubagentRunFeedItem(next));
      if (prev && prev.kind === 'tool_group') {
        prev.thoughts.push(item.reasoning!.trim());
        continue;
      }
      if (nextIsTool) {
        segments.push({
          kind: 'tool_group',
          id: `tgroup-${item.id}`,
          items: [],
          thoughts: [item.reasoning!.trim()],
        });
        continue;
      }
    }

    segments.push({ kind: 'item', id: item.id, item });
  }

  return segments.filter(seg => seg.kind !== 'tool_group' || seg.items.length > 0 || seg.thoughts.length > 0);
}

export function summarizeToolGroup(items: FeedItem[]): {
  headline: string;
  detail: string;
  status: 'running' | 'succeeded' | 'denied' | 'failed';
  reversibleCount: number;
  failedCount: number;
  runningItem?: FeedItem;
} {
  const runningItem = items.find(i => i.toolStatus === 'running');
  const failedCount = items.filter(i => i.toolStatus === 'failed' || i.toolStatus === 'denied').length;
  const reversibleCount = items.filter(i => i.reversible && i.receiptId).length;
  const status: 'running' | 'succeeded' | 'denied' | 'failed' = runningItem
    ? 'running'
    : items.some(i => i.toolStatus === 'failed')
      ? 'failed'
      : items.some(i => i.toolStatus === 'denied')
        ? 'denied'
        : 'succeeded';

  if (items.length === 1) {
    const only = items[0]!;
    return {
      headline: only.text,
      detail: '',
      status,
      reversibleCount,
      failedCount,
      runningItem,
    };
  }

  const counts = new Map<string, number>();
  for (const item of items) {
    const label = item.toolName ? formatCapabilityLabel(item.toolName) : 'Action';
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const parts: string[] = [];
  for (const [label, count] of counts) {
    parts.push(count > 1 ? `${label} ×${count}` : label);
    if (parts.length >= 3) break;
  }
  if (counts.size > 3) {
    parts.push(`+${counts.size - 3} more`);
  }

  const headline = runningItem
    ? `Running: ${runningItem.text}`
    : `Used ${items.length} tool${items.length === 1 ? '' : 's'}`;
  return {
    headline,
    detail: parts.join(' · '),
    status,
    reversibleCount,
    failedCount,
    runningItem,
  };
}

export function basenamePath(fullPath: string): string {
  const cleaned = fullPath.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || fullPath;
}

// ============================================================================
// Wave 3 Typed API Client Functions
// ============================================================================

export interface InboxApiSummary {
  pendingApprovals: PendingApproval[];
  pendingQuestions: PendingAskUser[];
  runningSessionIds: string[];
  activeSubagents: SubagentRunDto[];
  activeBgTasks: BackgroundTaskDto[];
  recentAutomations: AutomationRunRecordDto[];
  gitSummary: GitStatusDetailed | null;
}

// 1. Inbox & Workspace & Trust
export function fetchInbox(): Promise<InboxApiSummary> {
  return apiJson<InboxApiSummary>('/api/inbox');
}

export async function fetchWorkspaceTree(opts?: {
  maxDepth?: number;
  maxEntries?: number;
}): Promise<{ workspace: string; tree: WorkspaceFileTreeNodeDto[] }> {
  const qs = new URLSearchParams();
  if (opts?.maxDepth !== undefined) qs.set('maxDepth', String(opts.maxDepth));
  if (opts?.maxEntries !== undefined) qs.set('maxEntries', String(opts.maxEntries));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return apiJson<{ workspace: string; tree: WorkspaceFileTreeNodeDto[] }>(`/api/workspace/tree${suffix}`);
}

export function saveWorkspaceFile(path: string, content: string): Promise<{ path: string; sizeBytes?: number; ok?: boolean }> {
  return apiJson<{ path: string; sizeBytes?: number; ok?: boolean }>('/api/workspace/file', jsonPut({ path, content }));
}

export async function searchSessionsApi(query: string, limit?: number): Promise<SessionSearchHit[]> {
  const qs = new URLSearchParams({ q: query });
  if (limit !== undefined) qs.set('limit', String(limit));
  const res = await apiJson<{ query: string; results: SessionSearchHit[] }>(`/api/workspace/search?${qs.toString()}`);
  return res.results ?? [];
}

export function fetchWorkspaceTrust(): Promise<WorkspaceTrustDto> {
  return apiJson<WorkspaceTrustDto>('/api/workspace/trust');
}

export function setWorkspaceTrustApi(trusted: boolean): Promise<WorkspaceTrustDto> {
  return apiJson<WorkspaceTrustDto>('/api/workspace/trust', jsonPut({ trusted }));
}

export async function fetchDiagnostics(file?: string): Promise<CodeDiagnostic[]> {
  const suffix = file ? `?file=${encodeURIComponent(file)}` : '';
  const res = await apiJson<{ diagnostics: CodeDiagnostic[] }>(`/api/lsp/diagnostics${suffix}`);
  return res.diagnostics ?? [];
}

export async function fetchConditionalRules(): Promise<ConditionalRuleDto[]> {
  const res = await apiJson<{ rules: ConditionalRuleDto[] }>('/api/rules');
  return res.rules ?? [];
}

// 2. Git & Worktrees
export function fetchGitStatus(cwd?: string): Promise<GitStatusDetailed> {
  const suffix = cwd ? `?cwd=${encodeURIComponent(cwd)}` : '';
  return apiJson<GitStatusDetailed>(`/api/git/status${suffix}`);
}

export async function fetchGitDiff(opts?: {
  scope?: GitDiffScope;
  baseRef?: string;
  path?: string;
  contextLines?: number;
  includeUntracked?: boolean;
  cwd?: string;
}): Promise<ParsedFileDiff[]> {
  const qs = new URLSearchParams();
  if (opts?.scope) qs.set('scope', opts.scope);
  if (opts?.baseRef) qs.set('baseRef', opts.baseRef);
  if (opts?.path) qs.set('path', opts.path);
  if (opts?.contextLines !== undefined) qs.set('contextLines', String(opts.contextLines));
  if (opts?.includeUntracked !== undefined) qs.set('includeUntracked', opts.includeUntracked ? '1' : '0');
  if (opts?.cwd) qs.set('cwd', opts.cwd);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const res = await apiJson<{ files: ParsedFileDiff[] }>(`/api/git/diff${suffix}`);
  return res.files ?? [];
}

export function gitStage(paths: string[], cwd?: string): Promise<unknown> {
  return apiJson('/api/git/stage', jsonPost({ paths, ...(cwd ? { cwd } : {}) }));
}

export function gitUnstage(paths: string[], cwd?: string): Promise<unknown> {
  return apiJson('/api/git/unstage', jsonPost({ paths, ...(cwd ? { cwd } : {}) }));
}

export function gitDiscard(paths: string[], cwd?: string): Promise<unknown> {
  return apiJson('/api/git/discard', jsonPost({ paths, ...(cwd ? { cwd } : {}) }));
}

export function gitStageHunk(patch: string, cwd?: string): Promise<unknown> {
  return apiJson('/api/git/stage-hunk', jsonPost({ patch, ...(cwd ? { cwd } : {}) }));
}

export function gitCommit(
  message: string,
  opts?: { amend?: boolean; allowEmpty?: boolean; cwd?: string },
): Promise<{ commit?: string; branch?: string; summary?: string }> {
  return apiJson('/api/git/commit', jsonPost({ message, ...opts }));
}

export async function fetchGitBranches(cwd?: string): Promise<GitBranchInfo[]> {
  const suffix = cwd ? `?cwd=${encodeURIComponent(cwd)}` : '';
  const res = await apiJson<{ branches: GitBranchInfo[] }>(`/api/git/branches${suffix}`);
  return res.branches ?? [];
}

export function gitCheckoutBranch(
  name: string,
  opts?: { create?: boolean; baseRef?: string; cwd?: string },
): Promise<unknown> {
  return apiJson('/api/git/checkout', jsonPost({ name, ...opts }));
}

export function gitPush(opts?: {
  remote?: string;
  branch?: string;
  setUpstream?: boolean;
  forceWithLease?: boolean;
  cwd?: string;
}): Promise<unknown> {
  return apiJson('/api/git/push', jsonPost(opts ?? {}));
}

export function gitCreatePr(opts: {
  title: string;
  body?: string;
  base?: string;
  head?: string;
  draft?: boolean;
  cwd?: string;
}): Promise<{ url?: string; number?: number }> {
  return apiJson('/api/git/pr', jsonPost(opts));
}

export async function fetchWorktrees(): Promise<GitWorktreeInfo[]> {
  const res = await apiJson<{ worktrees: GitWorktreeInfo[] }>('/api/git/worktrees');
  return res.worktrees ?? [];
}

export function createWorktreeApi(opts: {
  name?: string;
  branch?: string;
  baseRef?: string;
  createBranch?: boolean;
  location?: 'sibling' | 'harness';
  includeFiles?: boolean;
}): Promise<{ worktree?: GitWorktreeInfo; path?: string; branch?: string }> {
  return apiJson('/api/git/worktrees', jsonPost(opts));
}

export function removeWorktreeApi(
  path: string,
  opts?: { force?: boolean; deleteBranch?: boolean; forceDeleteBranch?: boolean },
): Promise<{ removed?: boolean }> {
  return apiJson('/api/git/worktrees', {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path, ...opts }),
  });
}

export function mergeWorktreeApi(
  path: string,
  opts?: {
    targetBranch?: string;
    strategy?: 'merge' | 'squash';
    commitMessage?: string;
    noFastForward?: boolean;
    abortOnConflict?: boolean;
    removeAfterMerge?: boolean;
    deleteBranchAfterMerge?: boolean;
  },
): Promise<{ merged: boolean; conflicts?: string[] }> {
  return apiJson('/api/git/worktrees/merge', jsonPost({ path, ...opts }));
}

export async function fetchSessionWorktree(sessionId: string): Promise<string | null> {
  const res = await apiJson<{ sessionId: string; worktreePath: string | null }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/worktree`,
  );
  return res.worktreePath ?? null;
}

export function setSessionWorktreeApi(
  sessionId: string,
  worktreePath: string | null,
): Promise<{ sessionId: string; worktreePath: string | null }> {
  return apiJson(
    `/api/sessions/${encodeURIComponent(sessionId)}/worktree`,
    jsonPut({ worktreePath }),
  );
}

// 3. Session Ergonomics
export function steerSessionApi(
  sessionId: string,
  text: string,
): Promise<{ sessionId: string; queued: boolean; pendingCount: number }> {
  return apiJson(`/api/sessions/${encodeURIComponent(sessionId)}/steer`, jsonPost({ text }));
}

export function askSideQuestionApi(
  sessionId: string,
  question: string,
  opts?: { modelId?: string; model?: string; thinkingLevel?: ThinkingLevel },
): Promise<SideQuestionResultDto> {
  return apiJson(
    `/api/sessions/${encodeURIComponent(sessionId)}/side-question`,
    jsonPost({ question, ...opts }),
  );
}

export function forkSessionAtApi(
  sessionId: string,
  upToMessageIndex: number,
  title?: string,
): Promise<ForkSessionAtResultDto> {
  return apiJson(
    `/api/sessions/${encodeURIComponent(sessionId)}/fork`,
    jsonPost({ upToMessageIndex, ...(title ? { title } : {}) }),
  );
}

export function rewindSessionApi(
  sessionId: string,
  upToMessageIndex: number,
  opts?: { revertFiles?: boolean },
): Promise<RewindSessionResultDto> {
  return apiJson(
    `/api/sessions/${encodeURIComponent(sessionId)}/rewind`,
    jsonPost({ upToMessageIndex, revertFiles: Boolean(opts?.revertFiles) }),
  );
}

export function editRegenerateApi(
  sessionId: string,
  messageIndex: number,
  content: string,
): Promise<{ sessionId: string }> {
  return apiJson(
    `/api/sessions/${encodeURIComponent(sessionId)}/edit-regenerate`,
    jsonPost({ messageIndex, content }),
  );
}

export function compactSessionApi(
  sessionId: string,
  opts?: { fromIndex?: number; upToIndex?: number },
): Promise<CompactionResultDto> {
  return apiJson(`/api/sessions/${encodeURIComponent(sessionId)}/compact`, jsonPost(opts ?? {}));
}

export async function fetchSessionUsage(sessionId: string): Promise<SessionUsageRecordDto | null> {
  const res = await apiJson<{ sessionId: string; usage: SessionUsageRecordDto | null }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/usage`,
  );
  return res.usage ?? null;
}

export function fetchWorkspaceUsage(): Promise<WorkspaceUsageSummaryDto> {
  return apiJson<WorkspaceUsageSummaryDto>('/api/usage');
}

export function exportSessionAtifApi(sessionId: string, download = false): Promise<unknown> {
  const suffix = download ? '?download=1' : '';
  return apiJson(`/api/sessions/${encodeURIComponent(sessionId)}/atif${suffix}`);
}

// 4. Plan / Steps / AskUser
export async function fetchSessionPlan(sessionId: string): Promise<SessionPlan | null> {
  const res = await apiJson<{ sessionId: string; plan: SessionPlan | null }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/plan`,
  );
  return res.plan ?? null;
}

export async function saveSessionPlanApi(
  sessionId: string,
  patch: { title?: string; markdown?: string; status?: PlanStatus; comments?: PlanComment[] },
): Promise<SessionPlan> {
  const res = await apiJson<{ plan: SessionPlan }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/plan`,
    jsonPut(patch),
  );
  return res.plan;
}

export async function addPlanCommentApi(
  sessionId: string,
  comment: { lineStart: number; lineEnd?: number; quote?: string; body: string },
): Promise<PlanComment> {
  const res = await apiJson<{ comment: PlanComment }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/plan/comments`,
    jsonPost(comment),
  );
  return res.comment;
}

export async function resolvePlanCommentApi(
  sessionId: string,
  commentId: string,
  resolved = true,
): Promise<PlanComment> {
  const res = await apiJson<{ comment: PlanComment }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/plan/comments/${encodeURIComponent(commentId)}`,
    jsonPatch({ resolved }),
  );
  return res.comment;
}

export function approveSessionPlanApi(
  sessionId: string,
): Promise<{ plan: SessionPlan; approvalMode: ApprovalMode }> {
  return apiJson(`/api/sessions/${encodeURIComponent(sessionId)}/plan/approve`, jsonPost());
}

export async function fetchSessionSteps(sessionId: string): Promise<SessionStepsState | null> {
  const res = await apiJson<{ sessionId: string; steps: SessionStepsState | null }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/steps`,
  );
  return res.steps ?? null;
}

export async function fetchPendingQuestions(sessionId?: string): Promise<PendingAskUser[]> {
  const suffix = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
  const res = await apiJson<{ questions: PendingAskUser[] }>(`/api/questions${suffix}`);
  return res.questions ?? [];
}

export function answerQuestionApi(questionId: string, answers: AskUserAnswers): Promise<{ answered: boolean }> {
  return apiJson(`/api/questions/${encodeURIComponent(questionId)}/answer`, jsonPost({ answers }));
}

export function skipQuestionApi(questionId: string): Promise<{ skipped: boolean }> {
  return apiJson(`/api/questions/${encodeURIComponent(questionId)}/skip`, jsonPost());
}

// 5. Subagents Extended
export async function fetchSubagentHierarchy(sessionId?: string): Promise<SubagentHierarchyNodeDto[]> {
  const suffix = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
  const res = await apiJson<{ hierarchy: SubagentHierarchyNodeDto[] }>(`/api/subagent-runs/hierarchy${suffix}`);
  return res.hierarchy ?? [];
}

export function fetchSubagentTranscript(runId: string): Promise<SubagentTranscriptDto> {
  return apiJson<SubagentTranscriptDto>(`/api/subagent-runs/${encodeURIComponent(runId)}/transcript`);
}

export function steerSubagentApi(
  runId: string,
  message: string,
): Promise<{ mode: 'steered' | 'resumed'; run: SubagentRunDto }> {
  return apiJson(`/api/subagent-runs/${encodeURIComponent(runId)}/message`, jsonPost({ message }));
}

export async function launchSubagentApi(opts: {
  name?: string;
  displayName?: string;
  goal: string;
  prompt?: string;
  capabilities?: string[];
  model?: string;
  worktree?: boolean;
  parentSessionId?: string;
  parentRunId?: string;
  maxTurns?: number;
}): Promise<SubagentRunDto> {
  const res = await apiJson<{ run: SubagentRunDto }>('/api/subagent-runs/launch', jsonPost(opts));
  return res.run;
}

// 6. Browser & Preview
export async function fetchBrowserState(sessionId?: string): Promise<BrowserSessionStateDto | null> {
  const suffix = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
  const res = await apiJson<{ state: BrowserSessionStateDto | null }>(`/api/browser/state${suffix}`);
  return res.state ?? null;
}

export function browserNavigateApi(url: string, sessionId?: string): Promise<unknown> {
  return apiJson('/api/browser/navigate', jsonPost({ url, ...(sessionId ? { sessionId } : {}) }));
}

export function browserClickApi(
  target: string | { x: number; y: number },
  sessionId?: string,
): Promise<unknown> {
  const payload = typeof target === 'string'
    ? { selector: target, ...(sessionId ? { sessionId } : {}) }
    : { x: target.x, y: target.y, ...(sessionId ? { sessionId } : {}) };
  return apiJson('/api/browser/click', jsonPost(payload));
}

export function browserTypeApi(selector: string, text: string, sessionId?: string): Promise<unknown> {
  return apiJson('/api/browser/type', jsonPost({ selector, text, ...(sessionId ? { sessionId } : {}) }));
}

export function browserScreenshotApi(sessionId?: string): Promise<unknown> {
  return apiJson('/api/browser/screenshot', jsonPost(sessionId ? { sessionId } : {}));
}

export async function browserSetControlApi(
  active: boolean,
  sessionId?: string,
): Promise<BrowserSessionStateDto | null> {
  const res = await apiJson<{ state: BrowserSessionStateDto | null }>(
    '/api/browser/control',
    jsonPost({ active, ...(sessionId ? { sessionId } : {}) }),
  );
  return res.state ?? null;
}

export async function fetchPreviewPorts(ports?: number[]): Promise<LocalPreviewTargetDto[]> {
  const suffix = ports && ports.length > 0 ? `?ports=${encodeURIComponent(ports.join(','))}` : '';
  const res = await apiJson<{ ports: LocalPreviewTargetDto[] }>(`/api/preview/ports${suffix}`);
  return res.ports ?? [];
}

// 7. Terminals & Background Tasks
export async function fetchTerminals(): Promise<TerminalSessionDto[]> {
  const res = await apiJson<{ terminals: TerminalSessionDto[] }>('/api/terminals');
  return res.terminals ?? [];
}

export async function createTerminalApi(opts?: {
  title?: string;
  cwd?: string;
  cols?: number;
  rows?: number;
  shell?: string;
}): Promise<TerminalSessionDto> {
  const res = await apiJson<{ terminal: TerminalSessionDto }>('/api/terminals', jsonPost(opts ?? {}));
  return res.terminal;
}

export async function fetchTerminalBuffer(id: string): Promise<string> {
  const res = await apiJson<{ id: string; buffer: string }>(`/api/terminals/${encodeURIComponent(id)}/buffer`);
  return res.buffer ?? '';
}

export function writeTerminalApi(id: string, data: string): Promise<{ ok: boolean }> {
  return apiJson(`/api/terminals/${encodeURIComponent(id)}/input`, jsonPost({ data }));
}

export function resizeTerminalApi(id: string, cols: number, rows: number): Promise<{ ok: boolean; cols: number; rows: number }> {
  return apiJson(`/api/terminals/${encodeURIComponent(id)}/resize`, jsonPost({ cols, rows }));
}

export function killTerminalApi(id: string): Promise<{ killed: boolean }> {
  return apiJson(`/api/terminals/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function fetchBgTasks(): Promise<BackgroundTaskDto[]> {
  const res = await apiJson<{ tasks: BackgroundTaskDto[] }>('/api/bg-tasks');
  return res.tasks ?? [];
}

export async function startBgTaskApi(opts: {
  command: string;
  cwd?: string;
  label?: string;
  env?: Record<string, string>;
}): Promise<BackgroundTaskDto> {
  const res = await apiJson<{ task: BackgroundTaskDto }>('/api/bg-tasks', jsonPost(opts));
  return res.task;
}

export function fetchBgTaskOutput(id: string, tailLines?: number): Promise<BackgroundTaskOutputDto> {
  const suffix = tailLines !== undefined ? `?tailLines=${encodeURIComponent(String(tailLines))}` : '';
  return apiJson<BackgroundTaskOutputDto>(`/api/bg-tasks/${encodeURIComponent(id)}/output${suffix}`);
}

export async function stopBgTaskApi(id: string): Promise<BackgroundTaskDto> {
  const res = await apiJson<{ task: BackgroundTaskDto }>(`/api/bg-tasks/${encodeURIComponent(id)}/stop`, jsonPost());
  return res.task;
}

// 8. Automations
export async function fetchAutomations(): Promise<AutomationRecordDto[]> {
  const res = await apiJson<{ automations: AutomationRecordDto[] }>('/api/automations');
  return res.automations ?? [];
}

export async function createAutomationApi(payload: CreateAutomationPayload): Promise<AutomationRecordDto> {
  const res = await apiJson<{ automation: AutomationRecordDto }>('/api/automations', jsonPost(payload));
  return res.automation;
}

export async function updateAutomationApi(
  id: string,
  patch: UpdateAutomationPayload,
): Promise<AutomationRecordDto> {
  const res = await apiJson<{ automation: AutomationRecordDto }>(
    `/api/automations/${encodeURIComponent(id)}`,
    jsonPatch(patch),
  );
  return res.automation;
}

export function deleteAutomationApi(id: string): Promise<{ deleted: boolean }> {
  return apiJson(`/api/automations/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function runAutomationNowApi(id: string): Promise<AutomationRunRecordDto> {
  const res = await apiJson<{ run: AutomationRunRecordDto }>(`/api/automations/${encodeURIComponent(id)}/run`, jsonPost());
  return res.run;
}

export async function fetchAutomationRuns(opts?: {
  automationId?: string;
  limit?: number;
}): Promise<AutomationRunRecordDto[]> {
  const qs = new URLSearchParams();
  if (opts?.automationId) qs.set('automationId', opts.automationId);
  if (opts?.limit !== undefined) qs.set('limit', String(opts.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const res = await apiJson<{ runs: AutomationRunRecordDto[] }>(`/api/automations/runs${suffix}`);
  return res.runs ?? [];
}

// 9. Swarm
export async function fetchSwarmMessages(opts?: {
  since?: number;
  channel?: string;
  limit?: number;
}): Promise<SwarmMessage[]> {
  const qs = new URLSearchParams();
  if (opts?.since !== undefined) qs.set('since', String(opts.since));
  if (opts?.channel) qs.set('channel', opts.channel);
  if (opts?.limit !== undefined) qs.set('limit', String(opts.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const res = await apiJson<{ messages: SwarmMessage[] }>(`/api/swarm/messages${suffix}`);
  return res.messages ?? [];
}

export async function postSwarmMessageApi(
  text: string,
  opts?: { sender?: string; channel?: string },
): Promise<SwarmMessage> {
  const res = await apiJson<{ message: SwarmMessage }>(
    '/api/swarm/messages',
    jsonPost({ text, ...opts }),
  );
  return res.message;
}

export async function fetchSwarmTasks(opts?: {
  channel?: string;
  status?: SwarmTaskStatus;
}): Promise<SwarmTask[]> {
  const qs = new URLSearchParams();
  if (opts?.channel) qs.set('channel', opts.channel);
  if (opts?.status) qs.set('status', opts.status);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const res = await apiJson<{ tasks: SwarmTask[] }>(`/api/swarm/tasks${suffix}`);
  return res.tasks ?? [];
}
