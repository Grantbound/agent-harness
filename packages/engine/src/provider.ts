import { AnthropicModel } from './anthropic-provider.js';
import { CliModel } from './cli-provider.js';
import { DEFAULT_MODEL } from './constants.js';
import type { ChatMessage, ToolCall } from './context.js';
import type { ContextFillResult } from './pricing.js';
import { SecretManager } from './secrets.js';
import { openAiReasoningEffort, type ThinkingLevel } from './thinking.js';
import { isLoopbackBaseUrl, loadUserConfigSync, type ModelProfile, type ProviderKind } from './user-config.js';

export interface ChatMessageDocument {
  name?: string;
  mediaType: string;
  /** Raw base64 payload (or data: URI) for binary documents such as `application/pdf`, or plain text for `text/*`. */
  data: string;
}

declare module './context.js' {
  interface ChatMessage {
    /** Optional inline documents (e.g. `application/pdf`) sent as native multimodal content blocks on user turns. */
    documents?: ChatMessageDocument[];
  }
}

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  cacheCreationTokens?: number;
  estimatedUsd?: number;
  contextFill?: ContextFillResult;
}

export interface AssistantTurn {
  text: string;
  reasoning?: string;
  toolCalls: ToolCall[];
  usage?: TokenUsage;
  stopReason?: string;
}

export interface StreamOptions {
  signal?: AbortSignal;
  onTextDelta?: (text: string) => void;
  onReasoningDelta?: (text: string) => void;
}

export interface LanguageModel {
  readonly modelName?: string;
  complete(messages: ChatMessage[], tools: ToolSpec[], signal?: AbortSignal): Promise<AssistantTurn>;
  stream?(messages: ChatMessage[], tools: ToolSpec[], options?: StreamOptions): Promise<AssistantTurn>;
  withReasoningEffort?(effort: string): LanguageModel;
}

interface OpenAiToolCall {
  id?: string;
  function?: { name?: string; arguments?: unknown };
  extra_content?: Record<string, unknown>;
}

interface OpenAiMessage {
  content?: string | null | Array<{ text?: string | { value?: string } } | string>;
  reasoning_content?: string | null;
  tool_calls?: OpenAiToolCall[];
}

export interface ToolNameCodec {
  toWire(name: string): string;
  fromWire(name: string): string;
}

const OPENAI_FUNCTION_NAME_PATTERN = /[^a-zA-Z0-9_-]/g;

function sanitizeToolName(name: string): string {
  const cleaned = name.replace(OPENAI_FUNCTION_NAME_PATTERN, '_');
  return cleaned.length > 0 ? cleaned : 'tool';
}

// Grantbound capability ids (e.g. `workspace.read`) contain dots, but OpenAI-compatible
// function-calling APIs require names matching `^[a-zA-Z0-9_-]+$`. Map ids to
// wire-safe names and back through an explicit table, because reversing by string
// substitution is ambiguous for ids like `harness.memory.append_progress`.
export function createToolNameCodec(originalNames: Iterable<string>): ToolNameCodec {
  const toWireMap = new Map<string, string>();
  const fromWireMap = new Map<string, string>();
  const used = new Set<string>();
  for (const original of originalNames) {
    if (toWireMap.has(original)) continue;
    const base = sanitizeToolName(original);
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${base}_${suffix++}`;
    }
    used.add(candidate);
    toWireMap.set(original, candidate);
    fromWireMap.set(candidate, original);
  }
  return {
    toWire: name => toWireMap.get(name) ?? sanitizeToolName(name),
    fromWire: name => fromWireMap.get(name) ?? name,
  };
}

const MAX_ATTEMPTS = 3;
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const DEFAULT_HTTP_TIMEOUT_MS = 120_000;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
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

function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const secs = Number(headerValue);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 30_000);
  const dateMs = Date.parse(headerValue);
  if (Number.isFinite(dateMs)) return Math.min(Math.max(0, dateMs - Date.now()), 30_000);
  return undefined;
}

function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUS.has(status);
}

function flattenContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content === null || content === undefined) return '';
  if (Array.isArray(content)) {
    let out = '';
    for (const part of content) {
      if (typeof part === 'string') {
        out += part;
      } else if (part !== null && typeof part === 'object') {
        const record = part as { text?: unknown };
        if (typeof record.text === 'string') out += record.text;
        else if (record.text !== null && typeof record.text === 'object') {
          const inner = (record.text as { value?: unknown }).value;
          if (typeof inner === 'string') out += inner;
        }
      }
    }
    return out;
  }
  return '';
}

// Reasoning models (e.g. Qwen) leak chain-of-thought into the assistant `content`
// field, either as <think>...</think> blocks or as a preamble terminated by a
// stray </think>. Keep only the post-reasoning answer: drop balanced <think>
// blocks, and if a closing tag remains, keep only what follows the last one.
// Applied to the user-facing final answer (see cli.ts) rather than the replayed
// message history, so in-context reasoning is preserved for the agent loop.
export function stripReasoning(text: string): string {
  let out = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
  const lastClose = out.toLowerCase().lastIndexOf('</think>');
  if (lastClose !== -1) out = out.slice(lastClose + '</think>'.length);
  return out.trim();
}

function normalizeText(content: unknown): string {
  return flattenContent(content);
}

function normalizeArguments(args: unknown): string {
  if (typeof args === 'string') {
    if (args.trim().length === 0) return '{}';
    return args;
  }
  if (args === null || args === undefined) return '{}';
  try {
    return JSON.stringify(args);
  } catch {
    return '{}';
  }
}

function normalizeReasoningEffort(raw?: string): string | undefined {
  return openAiReasoningEffort(raw);
}

function extractTextDocumentContent(data: string): string {
  if (!data.startsWith('data:')) return data;
  const commaIdx = data.indexOf(',');
  if (commaIdx < 0) return data;
  const header = data.slice(0, commaIdx).toLowerCase();
  const payload = data.slice(commaIdx + 1);
  if (header.includes(';base64')) {
    try {
      return Buffer.from(payload, 'base64').toString('utf8');
    } catch {
      return payload;
    }
  }
  try {
    return decodeURIComponent(payload);
  } catch {
    return payload;
  }
}

export function serializeOpenAiMessage(message: ChatMessage, codec: ToolNameCodec): Record<string, unknown> {
  if (message.role === 'tool') {
    return { role: 'tool', content: message.content, tool_call_id: message.toolCallId };
  }
  if (message.role === 'assistant' && message.toolCalls?.length) {
    return {
      role: 'assistant',
      content: message.content || null,
      ...(message.reasoningContent ? { reasoning_content: message.reasoningContent } : {}),
      tool_calls: message.toolCalls.map(call => ({
        id: call.id,
        type: 'function',
        function: { name: codec.toWire(call.name), arguments: call.arguments },
        ...(call.extraContent ? { extra_content: call.extraContent } : {}),
      })),
    };
  }
  const hasImages = Boolean(message.images && message.images.length > 0);
  const hasDocuments = Boolean(message.documents && message.documents.length > 0);
  if (message.role === 'user' && (hasImages || hasDocuments)) {
    const parts: Array<Record<string, unknown>> = [];
    if (message.content) {
      parts.push({ type: 'text', text: message.content });
    }
    for (const img of message.images ?? []) {
      if (img.base64 && img.mimeType) {
        parts.push({
          type: 'image_url',
          image_url: { url: `data:${img.mimeType};base64,${img.base64}` },
        });
      }
    }
    for (const doc of message.documents ?? []) {
      if (!doc.data || !doc.mediaType) continue;
      const mediaType = doc.mediaType.trim().toLowerCase();
      if (mediaType === 'application/pdf') {
        const fileData = doc.data.startsWith('data:')
          ? doc.data
          : `data:application/pdf;base64,${doc.data}`;
        parts.push({
          type: 'file',
          file: {
            filename: doc.name?.trim() || 'document.pdf',
            file_data: fileData,
          },
        });
      } else if (mediaType.startsWith('text/')) {
        const textBody = extractTextDocumentContent(doc.data);
        const label = doc.name?.trim() ? `[Document: ${doc.name.trim()} (${mediaType})]` : `[Document (${mediaType})]`;
        parts.push({ type: 'text', text: `${label}\n${textBody}` });
      } else {
        const label = doc.name?.trim() || 'attachment';
        parts.push({ type: 'text', text: `[Attached document: ${label} (${mediaType})]` });
      }
    }
    return {
      role: 'user',
      content: parts.length > 0 ? parts : message.content,
    };
  }
  return {
    role: message.role,
    content: message.content,
    ...(message.role === 'assistant' && message.reasoningContent ? { reasoning_content: message.reasoningContent } : {}),
  };
}

const PROVIDER_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  'fd00:ec2::254',
  '::ffff:169.254.169.254',
  '::ffff:169.254.170.2',
  '::ffff:100.100.100.200',
  '::ffff:a9fe:a9fe',
  '::ffff:a9fe:aa02',
  '::ffff:6464:64c8',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
]);

/** Validate a model provider base URL (blocks metadata SSRF, embedded creds, and non-loopback HTTP when sending API keys). */
export function validateProviderBaseUrl(rawUrl: string, hasCredentials = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('PROVIDER_INVALID_BASE_URL: baseUrl must be a valid http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`PROVIDER_INVALID_BASE_URL: scheme "${parsed.protocol}" is not allowed`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('PROVIDER_INVALID_BASE_URL: embedded credentials in baseUrl are not allowed');
  }
  const cleanHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (PROVIDER_METADATA_HOSTS.has(cleanHost) || cleanHost.startsWith('169.254.')) {
    throw new Error(`PROVIDER_METADATA_URL_BLOCKED: cloud metadata endpoint "${cleanHost}" is forbidden`);
  }
  if (hasCredentials && parsed.protocol !== 'https:' && !isLoopbackBaseUrl(rawUrl)) {
    throw new Error('PROVIDER_INSECURE_TRANSPORT: refusing to transmit API credentials over non-loopback http://');
  }
  return parsed;
}

export class OpenAiCompatibleModel implements LanguageModel {
  constructor(
    private readonly options: {
      apiKey: string;
      baseUrl: string;
      model: string;
      timeoutMs?: number;
      reasoningEffort?: string;
      maxTokens?: number;
    },
  ) {}

  get modelName(): string {
    return this.options.model;
  }

  withReasoningEffort(effort: string): LanguageModel {
    return new OpenAiCompatibleModel({ ...this.options, reasoningEffort: effort });
  }

  async complete(messages: ChatMessage[], tools: ToolSpec[], signal?: AbortSignal): Promise<AssistantTurn> {
    validateProviderBaseUrl(this.options.baseUrl, Boolean(this.options.apiKey && this.options.apiKey !== 'local'));
    const url = `${this.options.baseUrl.replace(/\/$/, '')}/chat/completions`;
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    const originalNames = new Set<string>();
    for (const tool of tools) originalNames.add(tool.name);
    for (const message of messages) {
      if (message.role === 'assistant' && message.toolCalls) {
        for (const call of message.toolCalls) originalNames.add(call.name);
      }
    }
    const codec = createToolNameCodec(originalNames);
    const wireEffort = normalizeReasoningEffort(this.options.reasoningEffort);
    const body = {
      model: this.options.model,
      ...(wireEffort ? { reasoning_effort: wireEffort } : {}),
      ...(this.options.maxTokens && this.options.maxTokens > 0 ? { max_tokens: this.options.maxTokens } : {}),
      messages: messages.map(message => serializeOpenAiMessage(message, codec)),
      ...(tools.length > 0
        ? {
            tools: tools.map(tool => ({
              type: 'function',
              function: { name: codec.toWire(tool.name), description: tool.description, parameters: tool.inputSchema },
            })),
          }
        : {}),
    };
    const payload = JSON.stringify(body);
    let lastError: unknown;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      let response: Response;
      const reqSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs);
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.options.apiKey}`,
          },
          body: payload,
          redirect: 'error',
          signal: reqSignal,
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        lastError = error;
        if (attempt < MAX_ATTEMPTS - 1) {
          await sleep(150 * 2 ** attempt, signal);
          continue;
        }
        throw error;
      }
      if (!response.ok) {
        const detail = await response.text();
        const error = new Error(`MODEL_HTTP_${response.status}: ${detail.slice(0, 500)}`);
        lastError = error;
        if (isRetryableStatus(response.status) && attempt < MAX_ATTEMPTS - 1) {
          const retryMs = parseRetryAfterMs(response.headers?.get?.('retry-after') ?? null) ?? (150 * 2 ** attempt);
          await sleep(retryMs, signal);
          continue;
        }
        throw error;
      }
      const json = await response.json() as {
        choices?: Array<{ message?: OpenAiMessage; finish_reason?: string }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
      };
      const choice = json.choices?.[0];
      const message = choice?.message;
      const toolCalls: ToolCall[] = (message?.tool_calls ?? []).map((call, index) => ({
        id: call.id ?? `call_${index}`,
        name: codec.fromWire(typeof call.function?.name === 'string' ? call.function.name : ''),
        arguments: normalizeArguments(call.function?.arguments),
        ...(call.extra_content ? { extraContent: call.extra_content } : {}),
      }));
      const usage: TokenUsage | undefined = json.usage
        ? {
            inputTokens: json.usage.prompt_tokens ?? 0,
            outputTokens: json.usage.completion_tokens ?? 0,
            cachedTokens: json.usage.prompt_tokens_details?.cached_tokens ?? 0,
          }
        : undefined;
      const reasoning = typeof message?.reasoning_content === 'string' && message.reasoning_content.length > 0
        ? message.reasoning_content
        : undefined;
      return {
        text: normalizeText(message?.content),
        ...(reasoning ? { reasoning } : {}),
        toolCalls,
        usage,
        stopReason: choice?.finish_reason,
      };
    }
    throw lastError instanceof Error ? lastError : new Error('MODEL_HTTP_UNKNOWN: request failed');
  }

  async stream(messages: ChatMessage[], tools: ToolSpec[], options?: StreamOptions): Promise<AssistantTurn> {
    validateProviderBaseUrl(this.options.baseUrl, Boolean(this.options.apiKey && this.options.apiKey !== 'local'));
    const url = `${this.options.baseUrl.replace(/\/$/, '')}/chat/completions`;
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    const originalNames = new Set<string>();
    for (const tool of tools) originalNames.add(tool.name);
    for (const message of messages) {
      if (message.role === 'assistant' && message.toolCalls) {
        for (const call of message.toolCalls) originalNames.add(call.name);
      }
    }
    const codec = createToolNameCodec(originalNames);
    const wireEffort = normalizeReasoningEffort(this.options.reasoningEffort);
    const body = {
      model: this.options.model,
      stream: true,
      stream_options: { include_usage: true },
      ...(wireEffort ? { reasoning_effort: wireEffort } : {}),
      ...(this.options.maxTokens && this.options.maxTokens > 0 ? { max_tokens: this.options.maxTokens } : {}),
      messages: messages.map(message => serializeOpenAiMessage(message, codec)),
      ...(tools.length > 0
        ? {
            tools: tools.map(tool => ({
              type: 'function',
              function: { name: codec.toWire(tool.name), description: tool.description, parameters: tool.inputSchema },
            })),
          }
        : {}),
    };

    const payloadStr = JSON.stringify(body);
    let response: Response | undefined;
    let streamAbortCtrl: AbortController | undefined;
    let detachOuterAbort: (() => void) | undefined;
    let lastError: unknown;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const ctrl = new AbortController();
      const onOuterAbort = () => ctrl.abort(options?.signal?.reason);
      if (options?.signal) {
        if (options.signal.aborted) {
          ctrl.abort(options.signal.reason);
        } else {
          options.signal.addEventListener('abort', onOuterAbort, { once: true });
        }
      }
      const headersTimer = setTimeout(() => {
        ctrl.abort(new DOMException('Model response headers timed out', 'TimeoutError'));
      }, timeoutMs);
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.options.apiKey}`,
          },
          body: payloadStr,
          redirect: 'error',
          signal: ctrl.signal,
        });
      } catch (err) {
        clearTimeout(headersTimer);
        options?.signal?.removeEventListener('abort', onOuterAbort);
        if (options?.signal?.aborted) throw err;
        lastError = err;
        if (attempt < MAX_ATTEMPTS - 1) {
          await sleep(150 * 2 ** attempt, options?.signal);
          continue;
        }
        throw err;
      }
      clearTimeout(headersTimer);
      if (!response.ok) {
        options?.signal?.removeEventListener('abort', onOuterAbort);
        const detail = await response.text().catch(() => '');
        const error = new Error(`MODEL_HTTP_${response.status}: ${detail.slice(0, 500)}`);
        lastError = error;
        if (isRetryableStatus(response.status) && attempt < MAX_ATTEMPTS - 1) {
          const retryMs = parseRetryAfterMs(response.headers?.get?.('retry-after') ?? null) ?? (150 * 2 ** attempt);
          await sleep(retryMs, options?.signal);
          continue;
        }
        throw error;
      }
      streamAbortCtrl = ctrl;
      detachOuterAbort = () => options?.signal?.removeEventListener('abort', onOuterAbort);
      break;
    }
    if (!response || !response.ok || !response.body) {
      detachOuterAbort?.();
      throw lastError instanceof Error ? lastError : new Error('MODEL_HTTP_UNKNOWN: stream failed');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let text = '';
    let reasoning = '';
    let stopReason: string | undefined;
    const toolAcc = new Map<number, { id: string; name: string; arguments: string; extraContent?: Record<string, unknown> }>();
    const wireIndexToSlot = new Map<number, number>();
    let usage: TokenUsage | undefined;

    const processLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      let chunk: {
        choices?: Array<{
          finish_reason?: string;
          delta?: {
            content?: string;
            reasoning_content?: string;
            tool_calls?: Array<{
              index?: number;
              id?: string;
              function?: { name?: string; arguments?: string };
              extra_content?: Record<string, unknown>;
            }>;
          };
        }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
      };
      try { chunk = JSON.parse(payload); } catch { return; }
      if (chunk.usage) {
        usage = {
          inputTokens: chunk.usage.prompt_tokens ?? 0,
          outputTokens: chunk.usage.completion_tokens ?? 0,
          cachedTokens: chunk.usage.prompt_tokens_details?.cached_tokens ?? 0,
        };
      }
      const choice = chunk.choices?.[0];
      if (choice?.finish_reason) stopReason = choice.finish_reason;
      const delta = choice?.delta;
      if (!delta) return;
      if (delta.reasoning_content) {
        reasoning += delta.reasoning_content;
        options?.onReasoningDelta?.(delta.reasoning_content);
      }
      if (delta.content) {
        text += delta.content;
        options?.onTextDelta?.(delta.content);
      }
      for (const tc of delta.tool_calls ?? []) {
        let idx: number;
        if (tc.index !== undefined) {
          const mappedIdx = wireIndexToSlot.get(tc.index);
          const baseIdx = mappedIdx ?? tc.index;
          const cur = toolAcc.get(baseIdx);
          if (cur && tc.id && cur.id && cur.id !== tc.id) {
            // Provider reused index for a distinct tool call id; allocate a new slot and remap follow-up chunks
            idx = toolAcc.size;
            wireIndexToSlot.set(tc.index, idx);
          } else {
            idx = baseIdx;
            if (mappedIdx === undefined) wireIndexToSlot.set(tc.index, idx);
          }
        } else if (tc.id) {
          const matched = [...toolAcc.entries()].find(([, e]) => e.id === tc.id);
          idx = matched ? matched[0] : toolAcc.size;
        } else {
          idx = toolAcc.size > 0 ? toolAcc.size - 1 : 0;
        }
        const existing = toolAcc.get(idx) ?? { id: tc.id ?? `call_${idx}`, name: '', arguments: '' };
        if (tc.id) existing.id = tc.id;
        if (tc.function?.name) existing.name += tc.function.name;
        if (tc.function?.arguments) existing.arguments += tc.function.arguments;
        if (tc.extra_content) existing.extraContent = tc.extra_content;
        toolAcc.set(idx, existing);
      }
    };

    // Activity-resetting idle timeout so active long-running generations are never cut off mid-stream
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        streamAbortCtrl?.abort(new DOMException('Model stream idle timeout', 'TimeoutError'));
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
      detachOuterAbort?.();
    }

    const toolCalls: ToolCall[] = [...toolAcc.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, entry]) => ({
        id: entry.id,
        name: codec.fromWire(entry.name),
        arguments: entry.arguments || '{}',
        ...(entry.extraContent ? { extraContent: entry.extraContent } : {}),
      }));

    return {
      text,
      ...(reasoning.length > 0 ? { reasoning } : {}),
      toolCalls,
      usage,
      stopReason,
    };
  }
}

export interface ModelConfig {
  provider?: ProviderKind;
  apiKey: string;
  baseUrl: string;
  model: string;
  cliPath?: string;
  reasoningEffort?: string;
  maxTokens?: number;
  contextWindow?: number;
  profileId?: string;
  label?: string;
}

export type ModelConfigOverrides = Partial<ModelConfig> & {
  thinkingLevel?: ThinkingLevel | string;
  apiKeySecret?: string;
};

function resolveProfileConfig(
  profile: ModelProfile,
  overrides: ModelConfigOverrides | undefined,
  saved: ReturnType<typeof loadUserConfigSync>,
  vault: SecretManager,
  vaultAnthropicKey: string | undefined,
  vaultOpenAiKey: string | undefined,
): ModelConfig | undefined {
  const provider: ProviderKind = overrides?.provider ?? profile.provider;
  const hasExplicitBaseUrl = Boolean(
    overrides && Object.prototype.hasOwnProperty.call(overrides, 'baseUrl') && overrides.baseUrl !== undefined,
  );
  const overrideModel = overrides?.model && overrides.model !== profile.id ? overrides.model : undefined;
  const reasoningEffort =
    overrides?.thinkingLevel
    ?? overrides?.reasoningEffort
    ?? process.env.GRANTBOUND_THINKING_LEVEL
    ?? process.env.GRANTBOUND_REASONING_EFFORT
    ?? process.env.OPENAI_REASONING_EFFORT
    ?? profile.defaultThinking
    ?? saved.reasoningEffort;
  const rawMaxOut = overrides?.maxTokens
    ?? (process.env.GRANTBOUND_MAX_OUTPUT_TOKENS ? Number(process.env.GRANTBOUND_MAX_OUTPUT_TOKENS) : undefined)
    ?? profile.maxOutputTokens
    ?? saved.maxOutputTokens;
  const maxTokens = typeof rawMaxOut === 'number' && Number.isFinite(rawMaxOut) && rawMaxOut > 0
    ? Math.floor(rawMaxOut)
    : undefined;
  const contextWindow = overrides?.contextWindow ?? profile.contextWindow ?? saved.contextWindow;

  if (provider === 'claude-cli' || provider === 'codex-cli') {
    return {
      provider,
      apiKey: '',
      baseUrl: '',
      model: overrideModel ?? profile.model ?? '',
      cliPath: overrides?.cliPath ?? profile.cliPath,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      profileId: profile.id,
      label: profile.label,
    };
  }

  const secretKey =
    (overrides?.apiKeySecret ? vault.getSecretForTarget(overrides.apiKeySecret, 'internal:provider') : undefined)
    ?? (profile.apiKeySecret ? vault.getSecretForTarget(profile.apiKeySecret, 'internal:provider') : undefined);

  if (provider === 'anthropic') {
    const apiKey =
      overrides?.apiKey
      ?? secretKey
      ?? profile.apiKey
      ?? process.env.ANTHROPIC_API_KEY
      ?? (saved.provider === 'anthropic' ? saved.apiKey : undefined)
      ?? vaultAnthropicKey;
    if (!apiKey) return undefined;
    const baseUrl = hasExplicitBaseUrl
      ? (overrides!.baseUrl!.trim() || 'https://api.anthropic.com')
      : (profile.baseUrl || process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com');
    return {
      provider: 'anthropic',
      apiKey,
      baseUrl,
      model: overrideModel || profile.model || process.env.ANTHROPIC_MODEL || 'claude-opus-5-5',
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(maxTokens ? { maxTokens } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      profileId: profile.id,
      label: profile.label,
    };
  }

  const baseUrl = hasExplicitBaseUrl
    ? (overrides!.baseUrl!.trim() || 'https://api.openai.com/v1')
    : (profile.baseUrl || 'https://api.openai.com/v1');
  const isLoopback = isLoopbackBaseUrl(baseUrl);
  const apiKey =
    overrides?.apiKey
    ?? secretKey
    ?? profile.apiKey
    ?? process.env.OPENAI_API_KEY
    ?? (saved.provider !== 'anthropic' ? saved.apiKey : undefined)
    ?? vaultOpenAiKey
    ?? (isLoopback ? 'local' : undefined);
  if (!apiKey) return undefined;

  return {
    provider: 'openai',
    apiKey,
    baseUrl,
    model: overrideModel || profile.model || DEFAULT_MODEL,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(maxTokens ? { maxTokens } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    profileId: profile.id,
    label: profile.label,
  };
}

export function resolveModelConfig(overrides?: ModelConfigOverrides, workspaceRoot?: string): ModelConfig | undefined {
  const saved = loadUserConfigSync();
  const vault = new SecretManager(workspaceRoot);
  const vaultAnthropicKey = vault.getSecretForTarget('ANTHROPIC_API_KEY', 'internal:provider');
  const vaultOpenAiKey = vault.getSecretForTarget('OPENAI_API_KEY', 'internal:provider');

  const profiles = Array.isArray(saved.models) ? saved.models : [];
  const requestedProfileId = overrides?.profileId?.trim();

  // 1. Explicit profileId lookup
  if (requestedProfileId && requestedProfileId !== 'default') {
    const matched = profiles.find(p => p.id === requestedProfileId);
    if (!matched) return undefined;
    return resolveProfileConfig(matched, overrides, saved, vault, vaultAnthropicKey, vaultOpenAiKey);
  }

  // 2. Match saved profile by id when caller passes --model <profileId> without conflicting provider/endpoint overrides
  if (
    profiles.length > 0
    && overrides?.model
    && !overrides.provider
    && !overrides.baseUrl
    && !overrides.apiKey
  ) {
    const byId = profiles.find(p => p.id === overrides.model);
    if (byId) {
      return resolveProfileConfig(byId, overrides, saved, vault, vaultAnthropicKey, vaultOpenAiKey);
    }
  }

  // 3. Default configured profile when user has configured models[] and no explicit provider/endpoint/model override was passed
  const hasExplicitEndpointOrModel = Boolean(
    overrides?.provider || overrides?.apiKey || overrides?.baseUrl || overrides?.model || overrides?.cliPath,
  );
  if (profiles.length > 0 && !hasExplicitEndpointOrModel) {
    const defaultProfile =
      (saved.defaultModelId ? profiles.find(p => p.id === saved.defaultModelId) : undefined)
      ?? profiles[0];
    if (defaultProfile) {
      return resolveProfileConfig(defaultProfile, overrides, saved, vault, vaultAnthropicKey, vaultOpenAiKey);
    }
  }

  // 4. Legacy single-provider & env fallback path
  const reasoningEffort =
    overrides?.thinkingLevel
    ?? overrides?.reasoningEffort
    ?? process.env.GRANTBOUND_THINKING_LEVEL
    ?? process.env.GRANTBOUND_REASONING_EFFORT
    ?? process.env.OPENAI_REASONING_EFFORT
    ?? saved.reasoningEffort;

  // Respect explicit saved CLI provider even if ambient env vars exist (unless caller explicitly passed overrides.provider or overrides.apiKey)
  const savedCliProvider =
    !overrides?.provider && !overrides?.apiKey && (saved.provider === 'claude-cli' || saved.provider === 'codex-cli')
      ? saved.provider
      : undefined;

  const provider: ProviderKind =
    overrides?.provider
    ?? savedCliProvider
    ?? (process.env.ANTHROPIC_API_KEY && !overrides?.apiKey && !process.env.OPENAI_API_KEY
      ? 'anthropic'
      : !process.env.OPENAI_API_KEY && !overrides?.apiKey && saved.provider
        ? saved.provider
        : !process.env.OPENAI_API_KEY && !overrides?.apiKey && !saved.apiKey && vaultAnthropicKey && !vaultOpenAiKey
          ? 'anthropic'
          : 'openai');

  if (provider === 'claude-cli' || provider === 'codex-cli') {
    return {
      provider,
      apiKey: '',
      baseUrl: '',
      model: overrides?.model ?? (saved.provider === provider ? saved.model : undefined) ?? '',
      cliPath: overrides?.cliPath ?? (saved.provider === provider ? saved.cliPath : undefined),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
  }

  const hasExplicitBaseUrl = Boolean(overrides && Object.prototype.hasOwnProperty.call(overrides, 'baseUrl') && overrides.baseUrl !== undefined);
  const overrideSecretKey = overrides?.apiKeySecret
    ? vault.getSecretForTarget(overrides.apiKeySecret, 'internal:provider')
    : undefined;

  if (provider === 'anthropic') {
    const apiKey =
      overrides?.apiKey
      ?? overrideSecretKey
      ?? process.env.ANTHROPIC_API_KEY
      ?? (saved.provider === 'anthropic' ? saved.apiKey : undefined)
      ?? vaultAnthropicKey;
    if (!apiKey) return undefined;
    const rawAnthropicMaxOut = overrides?.maxTokens
      ?? (process.env.GRANTBOUND_MAX_OUTPUT_TOKENS ? Number(process.env.GRANTBOUND_MAX_OUTPUT_TOKENS) : undefined)
      ?? saved.maxOutputTokens;
    const maxTokens = typeof rawAnthropicMaxOut === 'number' && Number.isFinite(rawAnthropicMaxOut) && rawAnthropicMaxOut > 0
      ? Math.floor(rawAnthropicMaxOut)
      : undefined;
    const baseUrl = hasExplicitBaseUrl
      ? (overrides!.baseUrl!.trim() || 'https://api.anthropic.com')
      : (process.env.ANTHROPIC_BASE_URL ?? (saved.provider === 'anthropic' ? saved.baseUrl : undefined) ?? 'https://api.anthropic.com');
    return {
      provider: 'anthropic',
      apiKey,
      baseUrl,
      model: overrides?.model ?? process.env.ANTHROPIC_MODEL ?? (saved.provider === 'anthropic' ? saved.model : undefined) ?? 'claude-opus-5-5',
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(maxTokens ? { maxTokens } : {}),
    };
  }
  const baseUrl = hasExplicitBaseUrl
    ? (overrides!.baseUrl!.trim() || 'https://api.openai.com/v1')
    : (process.env.OPENAI_BASE_URL ?? (saved.provider !== 'anthropic' ? saved.baseUrl : undefined) ?? 'https://api.openai.com/v1');
  const isLoopback = isLoopbackBaseUrl(baseUrl);
  const apiKey =
    overrides?.apiKey
    ?? overrideSecretKey
    ?? process.env.OPENAI_API_KEY
    ?? (saved.provider !== 'anthropic' ? saved.apiKey : undefined)
    ?? vaultOpenAiKey
    ?? (isLoopback ? 'local' : undefined);
  if (!apiKey) return undefined;
  const rawMaxOut = overrides?.maxTokens
    ?? (process.env.GRANTBOUND_MAX_OUTPUT_TOKENS ? Number(process.env.GRANTBOUND_MAX_OUTPUT_TOKENS) : undefined)
    ?? saved.maxOutputTokens;
  const maxTokens = typeof rawMaxOut === 'number' && Number.isFinite(rawMaxOut) && rawMaxOut > 0 ? Math.floor(rawMaxOut) : undefined;
  return {
    apiKey,
    baseUrl,
    model: overrides?.model ?? process.env.OPENAI_MODEL ?? (saved.provider !== 'anthropic' ? saved.model : undefined) ?? DEFAULT_MODEL,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(maxTokens ? { maxTokens } : {}),
  };
}

export function createModel(overrides?: ModelConfigOverrides, workspaceRoot?: string): LanguageModel | undefined {
  const config = resolveModelConfig(overrides, workspaceRoot);
  if (!config) return undefined;
  if (config.provider === 'claude-cli' || config.provider === 'codex-cli') {
    return new CliModel({
      provider: config.provider,
      model: config.model || undefined,
      binaryPath: config.cliPath,
      cwd: workspaceRoot,
      reasoningEffort: config.reasoningEffort,
    });
  }
  if (config.provider === 'anthropic') {
    return new AnthropicModel(config);
  }
  return new OpenAiCompatibleModel(config);
}

export function modelFromEnv(): LanguageModel | undefined {
  return createModel();
}
