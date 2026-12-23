import type { ChatMessage, ToolCall } from './context.js';
import {
  createToolNameCodec,
  validateProviderBaseUrl,
  type AssistantTurn,
  type LanguageModel,
  type StreamOptions,
  type TokenUsage,
  type ToolSpec,
} from './provider.js';
import { anthropicThinkingBudget } from './thinking.js';

export interface AnthropicConfig {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  maxTokens?: number;
  reasoningEffort?: string;
}

const ANTHROPIC_MAX_ATTEMPTS = 3;

function isRetryableAnthropicStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('ABORTED'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('ABORTED'));
    }, { once: true });
  });
}

/**
 * Native Anthropic Messages API provider with:
 * - Prefix-stable prompt caching (`cache_control: { type: 'ephemeral' }` on static system prefix, last tool, and rolling conversation history)
 * - Full SSE streaming (`text_delta`, `thinking_delta`, `input_json_delta` tool calls)
 * - Accurate token & cache-read/write usage reporting + transient retry backoff
 */
export class AnthropicModel implements LanguageModel {
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly maxTokens: number;

  constructor(private readonly options: AnthropicConfig) {
    this.baseUrl = (options.baseUrl ?? 'https://api.anthropic.com').replace(/\/$/, '');
    this.model = options.model ?? 'claude-opus-5-5';
    this.maxTokens = options.maxTokens ?? 8192;
  }

  get modelName(): string {
    return this.model;
  }

  private buildBody(messages: ChatMessage[], tools: ToolSpec[], stream: boolean) {
    const originalNames = new Set<string>();
    for (const t of tools) originalNames.add(t.name);
    for (const m of messages) {
      if (m.role === 'assistant' && m.toolCalls) {
        for (const c of m.toolCalls) originalNames.add(c.name);
      }
    }
    const codec = createToolNameCodec(originalNames);

    const systemJoined = messages.filter(m => m.role === 'system').map(m => m.content).filter(Boolean).join('\n\n');
    let system: Array<{ type: 'text'; text: string; cache_control?: { type: 'ephemeral' } }> | undefined;
    if (systemJoined) {
      const dynamicSplitIdx = systemJoined.indexOf('\n\n## Goal\n');
      if (dynamicSplitIdx > 0) {
        const staticPrefix = systemJoined.slice(0, dynamicSplitIdx);
        const dynamicSuffix = systemJoined.slice(dynamicSplitIdx + 2);
        system = [
          { type: 'text', text: staticPrefix, cache_control: { type: 'ephemeral' } },
          { type: 'text', text: dynamicSuffix },
        ];
      } else {
        system = [{ type: 'text', text: systemJoined, cache_control: { type: 'ephemeral' } }];
      }
    }

    const nonSystem: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> = [];
    const pushBlocks = (role: 'user' | 'assistant', blocks: Array<Record<string, unknown>>) => {
      const prev = nonSystem[nonSystem.length - 1];
      if (prev && prev.role === role) {
        prev.content.push(...blocks);
      } else {
        nonSystem.push({ role, content: [...blocks] });
      }
    };
    for (const msg of messages) {
      if (msg.role === 'system') continue;
      if (msg.role === 'tool') {
        pushBlocks('user', [{ type: 'tool_result', tool_use_id: msg.toolCallId ?? 'unknown', content: msg.content || '(empty)' }]);
      } else if (msg.role === 'assistant') {
        const blocks: Array<Record<string, unknown>> = [];
        if (msg.content) blocks.push({ type: 'text', text: msg.content });
        for (const tc of msg.toolCalls ?? []) {
          let parsed: unknown = {};
          try { parsed = JSON.parse(tc.arguments); } catch { parsed = {}; }
          const safeInput = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
          blocks.push({ type: 'tool_use', id: tc.id, name: codec.toWire(tc.name), input: safeInput });
        }
        // Guard against Anthropic's 400 error on empty text blocks
        pushBlocks('assistant', blocks.length ? blocks : [{ type: 'text', text: ' ' }]);
      } else {
        const blocks: Array<Record<string, unknown>> = [];
        const allowedAnthropicImageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
        for (const img of msg.images ?? []) {
          if (allowedAnthropicImageTypes.has(img.mimeType) && img.base64) {
            blocks.push({
              type: 'image',
              source: {
                type: 'base64',
                media_type: img.mimeType,
                data: img.base64,
              },
            });
          }
        }
        for (const doc of msg.documents ?? []) {
          if (!doc.data || !doc.mediaType) continue;
          const mediaType = doc.mediaType.trim().toLowerCase();
          const rawData = doc.data.startsWith('data:')
            ? doc.data.slice(doc.data.indexOf(',') + 1)
            : doc.data;
          if (mediaType === 'application/pdf') {
            blocks.push({
              type: 'document',
              ...(doc.name?.trim() ? { title: doc.name.trim() } : {}),
              source: {
                type: 'base64',
                media_type: 'application/pdf',
                data: rawData,
              },
            });
          } else if (mediaType.startsWith('text/')) {
            blocks.push({
              type: 'document',
              ...(doc.name?.trim() ? { title: doc.name.trim() } : {}),
              source: {
                type: 'text',
                media_type: 'text/plain',
                data: doc.data,
              },
            });
          } else {
            const label = doc.name?.trim() || 'attachment';
            blocks.push({ type: 'text', text: `[Attached document: ${label} (${mediaType})]` });
          }
        }
        if (msg.content || blocks.length === 0) {
          blocks.push({ type: 'text', text: msg.content || ' ' });
        }
        pushBlocks('user', blocks);
      }
    }

    // Add a rolling cache breakpoint on the latest user/tool turn in multi-turn conversations
    // so prefix tokens across tool iterations hit Anthropic's prompt cache.
    if (nonSystem.length >= 3) {
      for (let i = nonSystem.length - 1; i >= 0; i--) {
        const turn = nonSystem[i]!;
        if (turn.role === 'user' && turn.content.length > 0) {
          const lastBlock = turn.content[turn.content.length - 1]!;
          lastBlock.cache_control = { type: 'ephemeral' };
          break;
        }
      }
    }

    const wireTools = tools.map((tool, idx) => ({
      name: codec.toWire(tool.name),
      description: tool.description,
      input_schema: tool.inputSchema,
      ...(idx === tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
    }));

    const thinkingBudget = anthropicThinkingBudget(this.options.reasoningEffort);
    const effectiveMaxTokens = thinkingBudget
      ? Math.max(this.maxTokens, thinkingBudget + 4096)
      : this.maxTokens;

    return {
      codec,
      body: {
        model: this.model,
        max_tokens: effectiveMaxTokens,
        ...(thinkingBudget ? { thinking: { type: 'enabled', budget_tokens: thinkingBudget } } : {}),
        ...(system ? { system } : {}),
        messages: nonSystem,
        ...(wireTools.length ? { tools: wireTools } : {}),
        stream,
      },
    };
  }

  private parseRetryAfterMs(headerValue: string | null): number | undefined {
    if (!headerValue) return undefined;
    const secs = Number(headerValue);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 30_000);
    const dateMs = Date.parse(headerValue);
    if (Number.isFinite(dateMs)) return Math.min(Math.max(0, dateMs - Date.now()), 30_000);
    return undefined;
  }

  private async fetchWithRetry(
    payload: string,
    signal?: AbortSignal,
    timeoutMs = 120_000,
    keepStreamController = false,
  ): Promise<{ res: Response; controller?: AbortController; detach?: () => void }> {
    validateProviderBaseUrl(this.baseUrl, Boolean(this.options.apiKey));
    let lastError: unknown;
    for (let attempt = 0; attempt < ANTHROPIC_MAX_ATTEMPTS; attempt++) {
      let res: Response;
      const ctrl = new AbortController();
      const onOuterAbort = () => ctrl.abort(signal?.reason);
      if (signal) {
        if (signal.aborted) ctrl.abort(signal.reason);
        else signal.addEventListener('abort', onOuterAbort, { once: true });
      }
      const headersTimer = setTimeout(() => {
        ctrl.abort(new DOMException('Anthropic response timed out', 'TimeoutError'));
      }, timeoutMs);
      try {
        res = await fetch(`${this.baseUrl}/v1/messages`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': this.options.apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: payload,
          redirect: 'error',
          signal: ctrl.signal,
        });
      } catch (err) {
        clearTimeout(headersTimer);
        signal?.removeEventListener('abort', onOuterAbort);
        if (signal?.aborted) throw err;
        lastError = err;
        if (attempt < ANTHROPIC_MAX_ATTEMPTS - 1) {
          await sleepMs(150 * 2 ** attempt, signal);
          continue;
        }
        throw err;
      }
      clearTimeout(headersTimer);
      if (!res.ok) {
        signal?.removeEventListener('abort', onOuterAbort);
        const detail = await res.text().catch(() => '');
        const error = new Error(`ANTHROPIC_HTTP_${res.status}: ${detail.slice(0, 500)}`);
        lastError = error;
        if (isRetryableAnthropicStatus(res.status) && attempt < ANTHROPIC_MAX_ATTEMPTS - 1) {
          const retryMs = this.parseRetryAfterMs(res.headers?.get?.('retry-after') ?? null) ?? (150 * 2 ** attempt);
          await sleepMs(retryMs, signal);
          continue;
        }
        throw error;
      }
      if (!keepStreamController) {
        signal?.removeEventListener('abort', onOuterAbort);
        return { res };
      }
      return { res, controller: ctrl, detach: () => signal?.removeEventListener('abort', onOuterAbort) };
    }
    throw lastError instanceof Error ? lastError : new Error('ANTHROPIC_HTTP_UNKNOWN: request failed');
  }

  withReasoningEffort(effort?: string): LanguageModel {
    return new AnthropicModel({ ...this.options, reasoningEffort: effort });
  }

  async complete(messages: ChatMessage[], tools: ToolSpec[], signal?: AbortSignal): Promise<AssistantTurn> {
    const { codec, body } = this.buildBody(messages, tools, false);
    const { res } = await this.fetchWithRetry(JSON.stringify(body), signal);
    const json = (await res.json()) as {
      content?: Array<{ type: string; text?: string; thinking?: string; id?: string; name?: string; input?: unknown }>;
      stop_reason?: string;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      };
    };
    const textParts: string[] = [];
    const reasoningParts: string[] = [];
    const toolCalls: ToolCall[] = [];
    for (const block of json.content ?? []) {
      if (block.type === 'text' && block.text) textParts.push(block.text);
      if (block.type === 'thinking' && block.thinking) reasoningParts.push(block.thinking);
      if (block.type === 'tool_use' && block.name) {
        toolCalls.push({
          id: block.id ?? `tool_${toolCalls.length}`,
          name: codec.fromWire(block.name),
          arguments: JSON.stringify(block.input ?? {}),
        });
      }
    }
    const usage: TokenUsage | undefined = json.usage
      ? {
          inputTokens: (json.usage.input_tokens ?? 0) + (json.usage.cache_creation_input_tokens ?? 0),
          outputTokens: json.usage.output_tokens ?? 0,
          cachedTokens: json.usage.cache_read_input_tokens ?? 0,
        }
      : undefined;
    const reasoning = reasoningParts.join('');
    return {
      text: textParts.join(''),
      ...(reasoning.length > 0 ? { reasoning } : {}),
      toolCalls,
      usage,
      stopReason: json.stop_reason,
    };
  }

  async stream(messages: ChatMessage[], tools: ToolSpec[], options?: StreamOptions): Promise<AssistantTurn> {
    const { codec, body } = this.buildBody(messages, tools, true);
    const timeoutMs = 120_000;
    const { res, controller, detach } = await this.fetchWithRetry(JSON.stringify(body), options?.signal, timeoutMs, true);
    if (!res.body) {
      detach?.();
      throw new Error(`ANTHROPIC_HTTP_${res.status}: empty response stream`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let text = '';
    let reasoning = '';
    let stopReason: string | undefined;
    const toolAcc = new Map<number, { id: string; name: string; json: string }>();
    const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };

    const processLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      let ev: Record<string, unknown>;
      try { ev = JSON.parse(payload) as Record<string, unknown>; } catch { return; }
      const type = String(ev.type ?? '');
      if (type === 'error') {
        const errObj = ev.error as { type?: string; message?: string } | undefined;
        throw new Error(`ANTHROPIC_STREAM_ERROR:${errObj?.type ?? 'unknown'}: ${errObj?.message ?? payload.slice(0, 300)}`);
      }
      if (type === 'message_start') {
        const u = (
          ev.message as {
            usage?: {
              input_tokens?: number;
              cache_read_input_tokens?: number;
              cache_creation_input_tokens?: number;
            };
          } | undefined
        )?.usage;
        if (u) {
          usage.inputTokens += (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
          usage.cachedTokens = (usage.cachedTokens ?? 0) + (u.cache_read_input_tokens ?? 0);
        }
      } else if (type === 'message_delta') {
        const delta = ev.delta as { stop_reason?: string } | undefined;
        if (delta?.stop_reason) stopReason = delta.stop_reason;
        const u = ev.usage as { output_tokens?: number } | undefined;
        // Anthropic message_delta.usage.output_tokens is cumulative across the message
        if (typeof u?.output_tokens === 'number') {
          usage.outputTokens = Math.max(usage.outputTokens, u.output_tokens);
        }
      } else if (type === 'content_block_start') {
        const idx = Number(ev.index ?? 0);
        const block = ev.content_block as { type?: string; id?: string; name?: string } | undefined;
        if (block?.type === 'tool_use') {
          toolAcc.set(idx, { id: block.id ?? `tool_${idx}`, name: codec.fromWire(block.name ?? ''), json: '' });
        }
      } else if (type === 'content_block_delta') {
        const idx = Number(ev.index ?? 0);
        const delta = ev.delta as { type?: string; text?: string; thinking?: string; partial_json?: string } | undefined;
        if (delta?.type === 'text_delta' && delta.text) {
          text += delta.text;
          options?.onTextDelta?.(delta.text);
        } else if (delta?.type === 'thinking_delta' && delta.thinking) {
          reasoning += delta.thinking;
          options?.onReasoningDelta?.(delta.thinking);
        } else if (delta?.type === 'input_json_delta' && delta.partial_json) {
          const entry = toolAcc.get(idx);
          if (entry) entry.json += delta.partial_json;
        }
      }
    };

    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        controller?.abort(new DOMException('Anthropic stream idle timeout', 'TimeoutError'));
      }, timeoutMs);
    };
    resetIdleTimer();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        resetIdleTimer();
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const rawLine of lines) processLine(rawLine);
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        for (const rawLine of buffer.split('\n')) processLine(rawLine);
      }
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      detach?.();
    }

    const toolCalls: ToolCall[] = [...toolAcc.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, entry]) => ({ id: entry.id, name: entry.name, arguments: entry.json || '{}' }));

    return {
      text,
      ...(reasoning.length > 0 ? { reasoning } : {}),
      toolCalls,
      usage,
      stopReason,
    };
  }
}
