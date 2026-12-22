import type { AllowlistRuleDto, FeedItem, SessionEventDto } from './types';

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
  'web.fetch': 'Fetch web page',
  'web.search': 'Search web',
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

export function suggestCommandPrefix(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) return '';
  const tokens = trimmed.split(/\s+/);
  if (tokens.length === 1) return tokens[0]!;
  // For common two-word CLI prefixes like `npm test`, `npm run`, `git status`, `cargo test`, `pnpm test`
  if (['npm', 'npx', 'pnpm', 'yarn', 'git', 'cargo', 'go', 'docker', 'kubectl', 'python', 'python3'].includes(tokens[0]!)) {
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
  // Handle unclosed <think> while streaming
  const openIdx = text.toLowerCase().indexOf('<think>');
  if (openIdx !== -1) {
    const trailing = text.slice(openIdx + '<think>'.length).trim();
    if (trailing) thoughts.push(trailing);
    text = text.slice(0, openIdx);
  }
  // Handle stray closing </think> preamble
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

export async function uploadAttachmentFile(file: File): Promise<import('./types').MessageAttachmentDto> {
  const dataBase64 = await readFileAsBase64(file);
  const res = await apiJson<{ attachment: import('./types').MessageAttachmentDto }>('/api/attachments', {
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
          ...(parsed.reasoning ? { reasoning: parsed.reasoning } : {}),
          ...(ev.modelId ? { modelId: ev.modelId } : {}),
          ...(ev.modelLabel ? { modelLabel: ev.modelLabel } : {}),
          ...(ev.thinkingLevel ? { thinkingLevel: ev.thinkingLevel } : {}),
          at: ev.at,
        });
      }
    } else if (ev.kind === 'tool' && ev.name) {
      const argsStr = ev.input !== undefined ? JSON.stringify(ev.input, null, 2) : undefined;
      const subagentRunId = ev.name === 'harness.subagent.run' ? extractSubagentRunId(ev.observation) : undefined;
      out.push({
        id: `ev-t-${idx}-${ev.receiptId ?? idx}`,
        kind: 'tool',
        text: summarizeToolAction(ev.name, argsStr),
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

/** Group consecutive non-subagent tool calls (and adjacent reasoning-only fragments) into a single
 * collapsible action block, while extracting harness.subagent.run entries into compact sidebar links. */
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

    // Fold reasoning-only assistant fragments into an adjacent tool group so a multi-step agent turn
    // stays collapsed in one clean block instead of fragmenting into multiple tool groups.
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

  // Summarize breakdown by capability label (e.g. "Read file ×3, Search code, Edit file")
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
