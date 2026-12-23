import type { ChatMessage } from './context.js';
import { maskObservations } from './context.js';
import type { ChatMessageDocument } from './provider.js';

/** Fast heuristic token estimate (~4 chars per token). */
export function estimateTokens(messages: ChatMessage[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += m.content.length;
    if (m.images?.length) chars += m.images.length * 4000;
    const docs = (m as ChatMessage & { documents?: ChatMessageDocument[] }).documents;
    if (docs?.length) chars += docs.length * 8000;
    if (m.reasoningContent) chars += m.reasoningContent.length;
    if (m.toolCalls) {
      for (const tc of m.toolCalls) {
        chars += tc.name.length + tc.arguments.length;
      }
    }
  }
  return Math.ceil(chars / 4);
}

export interface CompactionOptions {
  /** Target token ceiling before folding older turns (default: 48_000). */
  maxTokens?: number;
  /** Number of recent non-system messages to keep verbatim (default: 10). */
  keepRecentMessages?: number;
  /** Optional model-backed summarizer; falls back to deterministic extractive fold. */
  summarize?: (older: ChatMessage[]) => Promise<string>;
}

export interface CompactionResult {
  messages: ChatMessage[];
  compacted: boolean;
  estimatedTokens: number;
  droppedCount: number;
}

export interface CompactRangeOptions {
  /** Inclusive start index to compact (defaults to first non-system message). */
  fromIndex?: number;
  /** Inclusive end index to compact (defaults to last message). */
  upToIndex?: number;
  /** Optional custom summarizer (sync or async); falls back to deterministic extractive fold. */
  summarize?: (chunk: ChatMessage[]) => Promise<string> | string;
}

export interface CompactRangeResult {
  messages: ChatMessage[];
  compactedCount: number;
  summary: string;
}

/**
 * Multi-stage context compaction preserving prefix stability:
 *   Stage 1: Observation masking (replaces older tool outputs with short stubs).
 *   Stage 2: Structured fold of older middle turns when still above maxTokens.
 * Always keeps message[0] (system prompt) and message[1] (initial goal) intact
 * so provider prompt caches remain warm.
 */
export async function compactMessages(
  messages: ChatMessage[],
  options: CompactionOptions = {},
): Promise<CompactionResult> {
  const maxTokens = options.maxTokens ?? 48_000;
  const keepRecent = options.keepRecentMessages ?? 10;

  // Fast path: keep the raw conversation prefix 100% append-only while under
  // maxTokens so provider implicit KV prompt caches stay warm across turns.
  const estRaw = estimateTokens(messages);
  if (estRaw <= maxTokens) {
    return { messages, compacted: false, estimatedTokens: estRaw, droppedCount: 0 };
  }

  // Stage 1: observation masking (only when over maxTokens; preserve small observations <= 400 chars to avoid redundant re-reads)
  const masked = maskObservations(messages, undefined, 400);
  const est1 = estimateTokens(masked);
  if (est1 <= maxTokens || masked.length <= keepRecent + 2) {
    return { messages: masked, compacted: false, estimatedTokens: est1, droppedCount: 0 };
  }

  // Stage 2: fold middle messages between [system, initialGoal] and recent tail
  const head = masked.slice(0, 2);
  let splitIdx = Math.max(2, masked.length - keepRecent);
  // Never start `tail` on a `tool` message (which would orphan its parent assistant toolCalls)
  while (splitIdx > 2 && masked[splitIdx]?.role === 'tool') {
    splitIdx--;
  }
  // If backing up landed on index 2, try advancing forward past any leading tool block instead
  if (splitIdx <= 2) {
    splitIdx = Math.max(2, masked.length - keepRecent);
    while (splitIdx < masked.length && masked[splitIdx]?.role === 'tool') {
      splitIdx++;
    }
  }
  const middle = masked.slice(2, splitIdx);
  const tail = masked.slice(splitIdx);
  if (middle.length === 0) {
    return { messages: masked, compacted: false, estimatedTokens: est1, droppedCount: 0 };
  }

  const summaryText = options.summarize
    ? await options.summarize(middle)
    : deterministicFold(middle);

  const summaryBlock = `[Compacted history: ${middle.length} earlier messages summarized]\n${summaryText}`;
  // Preserve head[0] (system) and head[1] (initial goal) verbatim for prompt-cache prefix stability,
  // and guarantee strict role alternation with both head[1] and tail[0].
  const summaryRole: ChatMessage['role'] = head[1]?.role === 'user' ? 'assistant' : 'user';
  let adjustedTail = [...tail];
  const mergedMessages: ChatMessage[] = [...head, { role: summaryRole, content: summaryBlock }];
  // If tail starts with the same role as summaryRole (e.g. assistant after assistant), merge or insert a synthetic bridge
  if (adjustedTail.length > 0 && adjustedTail[0]!.role === summaryRole) {
    if (summaryRole === 'assistant' && !adjustedTail[0]!.toolCalls?.length) {
      mergedMessages[mergedMessages.length - 1] = {
        role: 'assistant',
        content: `${summaryBlock}\n\n${adjustedTail[0]!.content}`,
      };
      adjustedTail = adjustedTail.slice(1);
    } else if (summaryRole === 'assistant') {
      mergedMessages.push({ role: 'user', content: 'Continue from the compacted context above.' });
    } else {
      mergedMessages[mergedMessages.length - 1] = {
        role: 'user',
        content: `${summaryBlock}\n\n${adjustedTail[0]!.content}`,
      };
      adjustedTail = adjustedTail.slice(1);
    }
  }
  // Never end the compacted conversation on an assistant message (Anthropic & strict endpoints reject assistant prefill)
  if (adjustedTail.length === 0 && mergedMessages[mergedMessages.length - 1]?.role === 'assistant') {
    mergedMessages.push({ role: 'user', content: 'Continue from the compacted context above.' });
  }
  // If tail alone still exceeds maxTokens, truncate oversized individual tail tool messages to stay within budget
  let folded: ChatMessage[] = [...mergedMessages, ...adjustedTail];
  if (folded[folded.length - 1]?.role === 'assistant') {
    folded.push({ role: 'user', content: 'Continue from the context above.' });
  }
  if (estimateTokens(folded) > maxTokens) {
    const perMsgCharCap = Math.max(512, Math.floor((maxTokens * 4) / Math.max(folded.length, 4)));
    folded = folded.map((msg, idx) => {
      if (idx < mergedMessages.length) return msg;
      if (msg.role === 'tool' && msg.content.length > perMsgCharCap) {
        return { ...msg, content: `${msg.content.slice(0, perMsgCharCap)}\n[truncated during compaction]` };
      }
      return msg;
    });
  }
  return {
    messages: folded,
    compacted: true,
    estimatedTokens: estimateTokens(folded),
    droppedCount: middle.length,
  };
}

/**
 * Selective partial compaction ("summarize from here" / "summarize up to here") and
 * manual full compaction across an arbitrary inclusive `[fromIndex..upToIndex]` slice.
 * Preserves leading system messages by default and keeps tool-call/tool-result pairs intact.
 */
export async function compactMessagesRange(
  messages: ChatMessage[],
  options: CompactRangeOptions = {},
): Promise<CompactRangeResult> {
  if (messages.length === 0) {
    return { messages: [], compactedCount: 0, summary: '' };
  }

  let defaultStart = 0;
  while (defaultStart < messages.length && messages[defaultStart]?.role === 'system') {
    defaultStart++;
  }

  let start = options.fromIndex !== undefined
    ? Math.max(0, Math.floor(options.fromIndex))
    : defaultStart;
  let end = options.upToIndex !== undefined
    ? Math.min(messages.length - 1, Math.floor(options.upToIndex))
    : messages.length - 1;

  if (start >= messages.length || end < start) {
    return { messages: [...messages], compactedCount: 0, summary: '' };
  }

  // Keep assistant toolCalls and their following tool messages in the same partition
  while (start > 0 && messages[start]?.role === 'tool') {
    start--;
  }
  while (end + 1 < messages.length && messages[end + 1]?.role === 'tool') {
    end++;
  }

  const prefix = messages.slice(0, start);
  const chunk = messages.slice(start, end + 1);
  const suffix = messages.slice(end + 1);

  if (chunk.length === 0) {
    return { messages: [...messages], compactedCount: 0, summary: '' };
  }

  const rawSummary = options.summarize
    ? await options.summarize(chunk)
    : deterministicFold(chunk);
  const summary = String(rawSummary ?? '').trim() || '(no significant prior turns)';
  const prevRole = prefix[prefix.length - 1]?.role;
  const summaryRole: ChatMessage['role'] = prevRole === 'user' ? 'assistant' : 'user';
  const summaryMessage: ChatMessage = {
    role: summaryRole,
    content: `[Compacted history: ${chunk.length} messages summarized]\n${summary}`,
  };

  return {
    messages: [...prefix, summaryMessage, ...suffix],
    compactedCount: chunk.length,
    summary,
  };
}

function deterministicFold(messages: ChatMessage[]): string {
  const lines: string[] = [];
  for (const m of messages) {
    if (m.role === 'assistant' && m.toolCalls?.length) {
      lines.push(`- assistant called: ${m.toolCalls.map(t => t.name).join(', ')}`);
    } else if (m.role === 'assistant' && m.content.trim()) {
      lines.push(`- assistant: ${m.content.trim().slice(0, 200)}`);
    } else if (m.role === 'user' && m.content.trim()) {
      lines.push(`- user: ${m.content.trim().slice(0, 200)}`);
    }
  }
  return lines.slice(-30).join('\n') || '(no significant prior turns)';
}
