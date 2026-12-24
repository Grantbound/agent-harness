import React, { useCallback, useEffect, useRef, useState } from 'react';
import { basename } from 'node:path';
import { Box, Text, useApp, useInput } from 'ink';
import type { AuthorizedView, Receipt } from '@grantbound/core';
import {
  APPROVAL_MODES,
  compactMessagesRange,
  computeContextFill,
  estimateTokens,
  estimateUsageCost,
  getGitStatusDetailed,
  getModelContextWindow,
  isReadOnlyMode,
  isUnsafeAllowlistCommandPrefix,
  listWorktrees,
  normalizeThinkingLevel,
  nowIso,
  stripReasoning,
  THINKING_LEVEL_LABELS,
  THINKING_LEVELS,
  type ApprovalMode,
  type ApprovalRequest,
  type ChatMessage,
  type ConfiguredModelSummary,
  type ContextFillResult,
  type LoopUsage,
  type MessageAttachment,
  type PersistedSubagentRun,
  type ProviderKind,
  type SessionEvent,
  type SubagentApprovalRequest,
  type SubagentRunRecord,
  type ThinkingLevel,
  type ToolCall,
} from '@grantbound/harness-engine';
import type { HarnessSessionController } from '@grantbound/harness-server';
import { inkAuthorizedViewRenderer } from './renderer.js';

const MAX_FEED_ITEMS = 200;

/**
 * Strip ANSI CSI/OSC/DCS/C1 terminal escape sequences and Unicode BiDi override/isolate
 * control characters before rendering untrusted text in Ink `<Text>`.
 */
export function sanitizeTerminalText(raw: string): string {
  return String(raw ?? '')
    // OSC sequences (ESC ] ... BEL or ST)
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    // DCS / SOS / PM / APC sequences (ESC P/X/^/_ ... ST)
    .replace(/\u001b[PX^_][\s\S]*?(?:\u001b\\|$)/g, '')
    // CSI sequences (ESC [ ... final byte) and C1 CSI (0x9B)
    .replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, '')
    // Remaining 2-byte ESC sequences
    .replace(/\u001b[@-Z\\-_]/g, '')
    // C0 controls (except \n, \r, \t) and DEL/C1 controls
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
    // Unicode BiDi overrides, isolates, and direction marks
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
}

interface FeedItem {
  id: string;
  kind: 'user' | 'assistant' | 'tool' | 'system';
  text: string;
  meta?: string;
}

interface LiveUsageState {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  estimatedUsd: number;
  contextFill: ContextFillResult | null;
}

const EMPTY_USAGE: LiveUsageState = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  estimatedUsd: 0,
  contextFill: null,
};

export interface TuiAppProps {
  controller: HarnessSessionController;
  initialModelId?: string;
  initialThinkingLevel?: ThinkingLevel;
}

function appendFeed(prev: FeedItem[], ...items: FeedItem[]): FeedItem[] {
  const next = [...prev, ...items];
  return next.length > MAX_FEED_ITEMS ? next.slice(-MAX_FEED_ITEMS) : next;
}

function formatMessageMeta(modelLabel?: string, thinking?: ThinkingLevel): string | undefined {
  const parts: string[] = [];
  if (modelLabel) parts.push(modelLabel);
  if (thinking && thinking !== 'default') parts.push(`think:${thinking}`);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

function formatCompactTokens(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  if (safe >= 1_000_000) return `${(safe / 1_000_000).toFixed(2)}M`;
  if (safe >= 1_000) return `${(safe / 1_000).toFixed(1)}k`;
  return String(safe);
}

function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}

function getModeBadge(mode: ApprovalMode): {
  label: string;
  color: string;
  backgroundColor?: string;
  bold: boolean;
  readOnly: boolean;
} {
  if (mode === 'plan') {
    return { label: ' PLAN [RO] ', color: 'black', backgroundColor: 'cyan', bold: true, readOnly: true };
  }
  if (mode === 'explore') {
    return { label: ' EXPLORE [RO] ', color: 'white', backgroundColor: 'blue', bold: true, readOnly: true };
  }
  if (mode === 'debug') {
    return { label: ' DEBUG [RO] ', color: 'white', backgroundColor: 'magenta', bold: true, readOnly: true };
  }
  if (mode === 'turbo') {
    return { label: 'mode=turbo', color: 'red', bold: true, readOnly: false };
  }
  if (mode === 'ask') {
    return { label: 'mode=ask', color: 'yellow', bold: false, readOnly: false };
  }
  return { label: `mode=${mode}`, color: 'green', bold: false, readOnly: false };
}

function extractSubagentApprovalMeta(approval: ApprovalRequest): {
  subagentName?: string;
  subagentDisplayName?: string;
  subagentRunId?: string;
} {
  const top = approval as Partial<SubagentApprovalRequest>;
  const prev = approval.preview as Partial<SubagentApprovalRequest['preview']>;
  const subagentName = typeof top.subagentName === 'string' && top.subagentName.trim()
    ? top.subagentName.trim()
    : typeof prev?.subagentName === 'string' && prev.subagentName.trim()
      ? prev.subagentName.trim()
      : undefined;
  const subagentDisplayName = typeof top.subagentDisplayName === 'string' && top.subagentDisplayName.trim()
    ? top.subagentDisplayName.trim()
    : typeof prev?.subagentDisplayName === 'string' && prev.subagentDisplayName.trim()
      ? prev.subagentDisplayName.trim()
      : undefined;
  const subagentRunId = typeof top.subagentRunId === 'string' && top.subagentRunId.trim()
    ? top.subagentRunId.trim()
    : typeof prev?.subagentRunId === 'string' && prev.subagentRunId.trim()
      ? prev.subagentRunId.trim()
      : undefined;
  return {
    ...(subagentName ? { subagentName } : {}),
    ...(subagentDisplayName ? { subagentDisplayName } : {}),
    ...(subagentRunId ? { subagentRunId } : {}),
  };
}

function sessionEventsToChatMessages(events: unknown[]): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (const raw of events) {
    if (!raw || typeof raw !== 'object') continue;
    const ev = raw as {
      kind?: string;
      text?: string;
      attachments?: MessageAttachment[];
      name?: string;
      observation?: string;
      toolCalls?: ToolCall[];
      toolCallId?: string;
    };
    if (ev.kind === 'user' && (ev.text || (ev.attachments && ev.attachments.length > 0))) {
      const attSummary = ev.attachments && ev.attachments.length > 0
        ? `\n[Attached files: ${ev.attachments.map(a => (a.workspacePath ? `${a.name} (${a.workspacePath})` : a.name)).join(', ')}]`
        : '';
      messages.push({ role: 'user', content: `${ev.text ?? ''}${attSummary}`.trim() });
    } else if (ev.kind === 'assistant' && (ev.text || ev.toolCalls?.length)) {
      messages.push({
        role: 'assistant',
        content: ev.text ?? '',
        ...(ev.toolCalls?.length ? { toolCalls: ev.toolCalls } : {}),
      });
    } else if (ev.kind === 'tool' && ev.name) {
      const snippet = String(ev.observation ?? '').replace(/\s+/g, ' ').trim().slice(0, 600);
      messages.push({
        role: 'tool',
        content: `[prior tool ${ev.name}]: ${snippet}`,
        ...(ev.toolCallId ? { toolCallId: ev.toolCallId } : {}),
      });
    }
  }
  return messages;
}

function chatMessagesToSessionEvents(
  messages: ChatMessage[],
  compactedCount: number,
  afterTokens: number,
  summary: string,
): SessionEvent[] {
  const at = nowIso();
  const events: SessionEvent[] = [];
  for (const msg of messages) {
    if (msg.role === 'assistant') {
      events.push({
        kind: 'assistant',
        at,
        text: msg.content,
        ...(msg.toolCalls?.length ? { toolCalls: msg.toolCalls } : {}),
      });
    } else if (msg.role === 'tool') {
      events.push({
        kind: 'tool',
        at,
        name: 'compacted_tool',
        input: {},
        observation: msg.content,
        receiptId: 'compacted',
        status: 'succeeded',
        ...(msg.toolCallId ? { toolCallId: msg.toolCallId } : {}),
      });
    } else {
      events.push({
        kind: 'user',
        at,
        text: msg.content,
      });
    }
  }
  events.push({
    kind: 'compaction',
    at,
    droppedCount: compactedCount,
    estimatedTokens: afterTokens,
    summary,
  });
  return events;
}

function formatSubagentStatus(status: string): string {
  switch (status) {
    case 'running':
      return '● running';
    case 'completed':
      return '✓ completed';
    case 'failed':
      return '✗ failed';
    case 'cancelled':
      return '⊘ cancelled';
    default:
      return status;
  }
}

const UNTRUNCATED_APPROVAL_CAPS = new Set([
  'workspace.bash',
  'workspace.bg_start',
  'workspace.exec',
  'browser.navigate',
]);

const HIGH_RISK_NO_WILDCARD_ALLOWLIST_CAPS = new Set([
  'workspace.bash',
  'workspace.bg_start',
  'workspace.exec',
  'harness.subagent.run',
]);

export function deriveApprovalScope(approval: ApprovalRequest): {
  commandPrefix?: string;
  pathPrefix?: string;
  label: string;
  canAlwaysAllow: boolean;
  escalatedByUntrustedInput: boolean;
  escalatedByPromptInjection: boolean;
} {
  const escalatedByPromptInjection = Boolean(
    approval.escalatedByPromptInjection || approval.provenance?.includes('prompt_injection'),
  );
  const escalatedByUntrustedInput = Boolean(
    escalatedByPromptInjection || approval.escalatedByUntrustedInput || approval.provenance?.includes('untrusted_external'),
  );
  const capId = approval.capability.id;
  const inputObj = (approval.input && typeof approval.input === 'object' ? approval.input : {}) as Record<string, unknown>;
  if ((capId === 'workspace.bash' || capId === 'workspace.bg_start') && typeof inputObj.command === 'string') {
    const tokens = inputObj.command.trim().split(/\s+/).filter(Boolean);
    const first = tokens[0] ?? '';
    const second = tokens[1] ?? '';
    const prefix = ['git', 'npm', 'npx', 'pnpm', 'yarn', 'cargo', 'docker', 'kubectl'].includes(first) && second && !second.startsWith('-')
      ? `${first} ${second}`
      : first;
    if (prefix && !isUnsafeAllowlistCommandPrefix(prefix)) {
      return {
        commandPrefix: prefix,
        label: `"${sanitizeTerminalText(prefix)}*"`,
        canAlwaysAllow: !escalatedByUntrustedInput,
        escalatedByUntrustedInput,
        escalatedByPromptInjection,
      };
    }
    return {
      label: sanitizeTerminalText(capId),
      canAlwaysAllow: false,
      escalatedByUntrustedInput,
      escalatedByPromptInjection,
    };
  }
  if (typeof inputObj.path === 'string' && inputObj.path.trim()) {
    const cleanPath = inputObj.path.trim();
    return {
      pathPrefix: cleanPath,
      label: `"${sanitizeTerminalText(cleanPath)}"`,
      canAlwaysAllow: !escalatedByUntrustedInput,
      escalatedByUntrustedInput,
      escalatedByPromptInjection,
    };
  }
  const blocksWildcard = HIGH_RISK_NO_WILDCARD_ALLOWLIST_CAPS.has(capId) || capId.startsWith('mcp.');
  return {
    label: `ALL ${sanitizeTerminalText(capId)}`,
    canAlwaysAllow: !escalatedByUntrustedInput && !blocksWildcard,
    escalatedByUntrustedInput,
    escalatedByPromptInjection,
  };
}

export function formatApprovalPreview(approval: ApprovalRequest): string {
  const capId = approval.capability.id;
  const inputObj = (approval.input && typeof approval.input === 'object' ? approval.input : {}) as Record<string, unknown>;
  if ((capId === 'workspace.bash' || capId === 'workspace.bg_start') && typeof inputObj.command === 'string') {
    // Never silently truncate shell or background commands
    return `$ ${sanitizeTerminalText(inputObj.command)}`;
  }
  const full = sanitizeTerminalText(JSON.stringify(approval.input, null, 2));
  if (UNTRUNCATED_APPROVAL_CAPS.has(capId) || capId.startsWith('harness.schedule.')) {
    return full;
  }
  if (full.length <= 400) return full;
  const totalBytes = Buffer.byteLength(full, 'utf8');
  return `${full.slice(0, 400)}\n... [truncated: showing 400 of ${full.length} chars (${totalBytes} bytes total)]`;
}

export function TuiApp({ controller, initialModelId, initialThinkingLevel }: TuiAppProps) {
  const { exit } = useApp();
  const [mode, setMode] = useState<ApprovalMode>(controller.getMode());
  const [policyVersion, setPolicyVersion] = useState(controller.grantbound.policy.version());
  const [view, setView] = useState<AuthorizedView | null>(null);
  const [models, setModels] = useState<ConfiguredModelSummary[]>([]);
  const [selectedModelId, setSelectedModelId] = useState<string | undefined>(initialModelId);
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel>(initialThinkingLevel ?? 'default');
  const [pickerMode, setPickerMode] = useState<null | 'model' | 'thinking'>(null);
  const [pickerIndex, setPickerIndex] = useState(0);

  const [feed, setFeed] = useState<FeedItem[]>([
    {
      id: 'welcome',
      kind: 'system',
      text: `Connected to workspace: ${controller.workspace.root}. Type a prompt and press Enter. Ctrl+O = Model, Ctrl+T = Thinking, Tab = Inspector, Esc = Stop, Ctrl+U = Undo, /help = Commands.`,
    },
  ]);
  const [input, setInput] = useState('');
  const [streamingText, setStreamingText] = useState('');
  const [streamingThinking, setStreamingThinking] = useState(false);
  const streamingTextRef = useRef('');
  const [busy, setBusy] = useState(false);
  const [showInspector, setShowInspector] = useState(false);
  const [approvalQueue, setApprovalQueue] = useState<ApprovalRequest[]>([]);
  const [confirmTurboForRequestId, setConfirmTurboForRequestId] = useState<string | null>(null);
  const pendingApproval = approvalQueue[0] ?? null;
  const [receipts, setReceipts] = useState<Receipt[]>(controller.listReceipts());
  const [sessionId, setSessionId] = useState<string | undefined>(undefined);
  const sessionIdRef = useRef<string | undefined>(undefined);
  sessionIdRef.current = sessionId;
  const [liveUsage, setLiveUsage] = useState<LiveUsageState>(EMPTY_USAGE);
  const liveUsageRef = useRef<LiveUsageState>(EMPTY_USAGE);
  liveUsageRef.current = liveUsage;
  const [activeSubagentCount, setActiveSubagentCount] = useState<number>(
    () => controller.listSubagentRuns().filter(r => r.status === 'running').length,
  );

  const activeModel =
    models.find(m => m.id === selectedModelId)
    ?? models.find(m => m.isDefault)
    ?? models[0];
  const activeModelName = activeModel?.model || activeModel?.id || '';
  const activeModelNameRef = useRef(activeModelName);
  activeModelNameRef.current = activeModelName;

  const syncUsageTelemetry = useCallback(async (
    targetSessionId?: string,
    opts?: {
      fallbackDelta?: LoopUsage;
      fallbackEstimatedUsd?: number;
      fallbackContextFill?: ContextFillResult;
      modelOverride?: string;
    },
  ) => {
    const modelName = opts?.modelOverride || activeModelNameRef.current;
    const sid = targetSessionId ?? sessionIdRef.current;
    const persisted = sid ? await controller.store.getSessionUsage(sid).catch(() => undefined) : undefined;

    if (persisted && (persisted.inputTokens > 0 || persisted.outputTokens > 0 || persisted.cacheReadTokens > 0)) {
      const effectiveModel = persisted.model || modelName;
      const cost = estimateUsageCost(effectiveModel, {
        inputTokens: persisted.inputTokens,
        outputTokens: persisted.outputTokens,
        cacheReadTokens: persisted.cacheReadTokens,
        cacheCreationTokens: persisted.cacheCreationTokens,
      });
      const estimatedUsd = persisted.estimatedUsd > 0 ? persisted.estimatedUsd : cost.totalUsd;
      const fallbackFill = opts?.fallbackContextFill
        ?? liveUsageRef.current.contextFill
        ?? computeContextFill(
          persisted.inputTokens + persisted.outputTokens,
          getModelContextWindow(effectiveModel),
        );
      setLiveUsage({
        inputTokens: persisted.inputTokens,
        outputTokens: persisted.outputTokens,
        cacheReadTokens: persisted.cacheReadTokens,
        cacheCreationTokens: persisted.cacheCreationTokens,
        estimatedUsd,
        contextFill: fallbackFill,
      });
      return;
    }

    if (opts?.fallbackDelta || opts?.fallbackContextFill) {
      setLiveUsage(prev => {
        const inputTokens = prev.inputTokens + (opts.fallbackDelta?.inputTokens ?? 0);
        const outputTokens = prev.outputTokens + (opts.fallbackDelta?.outputTokens ?? 0);
        const cacheReadTokens = prev.cacheReadTokens + (opts.fallbackDelta?.cachedTokens ?? 0);
        const cacheCreationTokens = prev.cacheCreationTokens;
        const cost = estimateUsageCost(modelName, {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheCreationTokens,
        });
        const deltaUsd = opts.fallbackEstimatedUsd ?? opts.fallbackDelta?.estimatedUsd ?? 0;
        const estimatedUsd = cost.known ? cost.totalUsd : prev.estimatedUsd + deltaUsd;
        const contextFill = opts.fallbackContextFill
          ?? prev.contextFill
          ?? computeContextFill(inputTokens + outputTokens, getModelContextWindow(modelName));
        return {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheCreationTokens,
          estimatedUsd,
          contextFill,
        };
      });
    }
  }, [controller]);

  const refreshModels = useCallback(async (opts?: { preserveSelection?: boolean }) => {
    try {
      const snap = await controller.listConfiguredModels();
      setModels(snap.models);
      setSelectedModelId(prev => {
        if (opts?.preserveSelection && prev && snap.models.some(m => m.id === prev)) {
          return prev;
        }
        if (initialModelId && !opts?.preserveSelection && snap.models.some(m => m.id === initialModelId)) {
          return initialModelId;
        }
        return snap.defaultModelId ?? snap.models[0]?.id;
      });
      if (!opts?.preserveSelection && !initialThinkingLevel) {
        setThinkingLevel(snap.defaultThinking ?? 'default');
      }
    } catch {
      // ignore transient config load error
    }
  }, [controller, initialModelId, initialThinkingLevel]);

  const refreshView = useCallback(async () => {
    try {
      const next = await controller.getAuthorizedView('coder', undefined, sessionIdRef.current);
      setView(next);
      setPolicyVersion(controller.grantbound.policy.version());
      setMode(controller.getMode(sessionIdRef.current));
      setReceipts(controller.listReceipts());
      setActiveSubagentCount(controller.listSubagentRuns().filter(r => r.status === 'running').length);
    } catch {
      // ignore transient view refresh failure
    }
  }, [controller]);

  useEffect(() => {
    void refreshView();
    void refreshModels({ preserveSelection: false });
    const unsub = controller.subscribe(ev => {
      if (ev.type === 'reasoning_delta') {
        setStreamingThinking(true);
      } else if (ev.type === 'text_delta') {
        setStreamingThinking(false);
        streamingTextRef.current += ev.text;
        setStreamingText(stripReasoning(streamingTextRef.current));
      } else if (ev.type === 'tool_start') {
        setStreamingThinking(false);
        const committed = stripReasoning(streamingTextRef.current).trim();
        streamingTextRef.current = '';
        setStreamingText('');
        setFeed(prev =>
          appendFeed(
            prev,
            ...(committed ? [{ id: `pre-${ev.callId}`, kind: 'assistant' as const, text: committed }] : []),
            { id: `ts-${ev.callId}`, kind: 'tool', text: `▶ ${ev.name} ${ev.arguments.slice(0, 120)}` },
          ),
        );
      } else if (ev.type === 'tool_end') {
        setFeed(prev => appendFeed(prev, { id: `te-${ev.callId}`, kind: 'tool', text: `✓ ${ev.name} [${ev.receipt.status}] receipt=${ev.receipt.id.slice(0, 8)}` }));
        setReceipts(controller.listReceipts());
      } else if (ev.type === 'approval_required') {
        setApprovalQueue(prev => (prev.some(a => a.requestId === ev.approval.requestId) ? prev : [...prev, ev.approval]));
      } else if (ev.type === 'approval_resolved') {
        setApprovalQueue(prev => prev.filter(a => a.requestId !== ev.requestId));
      } else if (ev.type === 'view_invalidated' || ev.type === 'view_emitted') {
        void refreshView();
      } else if (ev.type === 'subagent_run_updated') {
        setActiveSubagentCount(controller.listSubagentRuns().filter(r => r.status === 'running').length);
      } else if (ev.type === 'run_finished') {
        setBusy(false);
        setStreamingThinking(false);
        const fallback = stripReasoning(streamingTextRef.current).trim();
        streamingTextRef.current = '';
        setStreamingText('');
        const finalText = stripReasoning(ev.result.text || '').trim() || fallback;
        if (finalText) {
          setFeed(prev =>
            appendFeed(prev, {
              id: `done-${Date.now()}`,
              kind: 'assistant',
              text: finalText,
              meta: formatMessageMeta(ev.modelLabel, ev.thinkingLevel),
            }),
          );
        }
        setReceipts(controller.listReceipts());
        void syncUsageTelemetry(ev.sessionId, {
          fallbackDelta: ev.result.usage,
          fallbackEstimatedUsd: ev.result.estimatedUsd,
          fallbackContextFill: ev.result.contextFill,
          modelOverride: ev.modelLabel,
        });
      } else if (ev.type === 'error') {
        setBusy(false);
        setStreamingThinking(false);
        streamingTextRef.current = '';
        setStreamingText('');
        setFeed(prev => appendFeed(prev, { id: `err-${Date.now()}`, kind: 'system', text: `Error: ${ev.message}` }));
      } else {
        // Forward-compatible handling for Wave 3 server events (`usage_updated`, `subagent_finished`)
        const ext = ev as unknown as {
          type?: string;
          sessionId?: string;
          contextFill?: ContextFillResult;
          usage?: {
            inputTokens?: number;
            outputTokens?: number;
            cacheReadTokens?: number;
            cachedTokens?: number;
            cacheCreationTokens?: number;
            estimatedUsd?: number;
          };
        };
        if (ext.type === 'usage_updated') {
          if (!ext.sessionId || ext.sessionId === sessionIdRef.current) {
            void syncUsageTelemetry(ext.sessionId, {
              fallbackContextFill: ext.contextFill,
            });
          }
        } else if (ext.type === 'subagent_finished') {
          setActiveSubagentCount(controller.listSubagentRuns().filter(r => r.status === 'running').length);
        }
      }
    });
    return unsub;
  }, [controller, refreshModels, refreshView, syncUsageTelemetry]);

  const switchMode = useCallback((nextMode: ApprovalMode) => {
    controller.setMode(nextMode, sessionIdRef.current);
    setMode(nextMode);
    void refreshView();
    const roNote = isReadOnlyMode(nextMode)
      ? ' (read-only workflow mode: mutating tools denied by Grantbound policy)'
      : '';
    setFeed(prev =>
      appendFeed(prev, {
        id: `m-${Date.now()}`,
        kind: 'system',
        text: `Mode switched to: ${nextMode}${roNote}`,
      }),
    );
  }, [controller, refreshView]);

  const selectModelProfile = useCallback((target: ConfiguredModelSummary) => {
    setSelectedModelId(target.id);
    if (target.defaultThinking) {
      setThinkingLevel(target.defaultThinking);
    }
    setFeed(prev =>
      appendFeed(prev, {
        id: `model-sel-${Date.now()}`,
        kind: 'system',
        text: `Selected model: ${target.label} (${target.provider}${target.model ? ` · ${target.model}` : ''})${target.defaultThinking ? ` · thinking=${target.defaultThinking}` : ''}`,
      }),
    );
  }, []);

  const openModelPicker = useCallback(() => {
    const idx = Math.max(0, models.findIndex(m => m.id === activeModel?.id));
    setPickerIndex(idx);
    setPickerMode('model');
  }, [activeModel?.id, models]);

  const openThinkingPicker = useCallback(() => {
    const idx = Math.max(0, THINKING_LEVELS.indexOf(thinkingLevel));
    setPickerIndex(idx);
    setPickerMode('thinking');
  }, [thinkingLevel]);

  const cycleThinkingLevel = useCallback(() => {
    setThinkingLevel(prev => {
      const idx = THINKING_LEVELS.indexOf(prev);
      const next = THINKING_LEVELS[(idx + 1) % THINKING_LEVELS.length] ?? 'default';
      setFeed(f =>
        appendFeed(f, {
          id: `think-${Date.now()}`,
          kind: 'system',
          text: `Thinking level: ${THINKING_LEVEL_LABELS[next]} (${next})`,
        }),
      );
      return next;
    });
  }, []);

  const handleSlashCommand = useCallback(async (trimmed: string): Promise<boolean> => {
    if (trimmed === '/help') {
      setFeed(prev =>
        appendFeed(prev, {
          id: `help-${Date.now()}`,
          kind: 'system',
          text: [
            'Commands:',
            '  /model                              Open interactive model picker (or press Ctrl+O)',
            '  /model <id|name>                    Switch active model for next messages',
            '  /model list                         List configured models',
            '  /model add <id> <provider> <model> [baseUrl]  Add a model profile',
            '  /model remove <id>                  Remove a configured model profile',
            '  /model default <id>                 Set default model profile',
            '  /thinking [level]  (or /think)      Set thinking level: default|off|low|medium|high|max (Ctrl+T cycles)',
            `  /mode <${APPROVAL_MODES.join('|')}>  Switch Grantbound mode`,
            '  /plan | /explore | /debug           Shortcuts to read-only workflow modes',
            '  /compact [from] [to]                Compact current session history via compactMessagesRange',
            '  /diff                               Show git status & changed files summary',
            '  /worktrees                          List active git worktrees',
            '  /usage                              Show session & workspace token usage, $ cost, and context fill %',
            '  /subagents                          List active and recent subagent runs',
            '  /new                                Start a fresh session',
          ].join('\n'),
        }),
      );
      return true;
    }

    if (trimmed === '/new') {
      setSessionId(undefined);
      sessionIdRef.current = undefined;
      setLiveUsage(EMPTY_USAGE);
      setMode(controller.getMode(undefined));
      void refreshView();
      setFeed(prev => appendFeed(prev, { id: `new-${Date.now()}`, kind: 'system', text: 'Started a fresh conversation session.' }));
      return true;
    }

    if (trimmed === '/plan' || trimmed === '/explore' || trimmed === '/debug') {
      const nextMode = trimmed.slice(1) as ApprovalMode;
      switchMode(nextMode);
      return true;
    }

    if (trimmed === '/mode') {
      const roTag = isReadOnlyMode(mode) ? ' [read-only]' : '';
      setFeed(prev =>
        appendFeed(prev, {
          id: `m-cur-${Date.now()}`,
          kind: 'system',
          text: `Current mode: ${mode}${roTag}. Available modes: ${APPROVAL_MODES.join(', ')}`,
        }),
      );
      return true;
    }

    if (trimmed.startsWith('/mode ')) {
      const nextMode = trimmed.slice(6).trim().toLowerCase() as ApprovalMode;
      if ((APPROVAL_MODES as readonly string[]).includes(nextMode)) {
        switchMode(nextMode);
      } else {
        setFeed(prev =>
          appendFeed(prev, {
            id: `m-err-${Date.now()}`,
            kind: 'system',
            text: `Invalid mode "${nextMode}". Use: ${APPROVAL_MODES.join(', ')}.`,
          }),
        );
      }
      return true;
    }

    if (trimmed === '/compact' || trimmed.startsWith('/compact ')) {
      const activeSid = sessionIdRef.current;
      if (!activeSid) {
        setFeed(prev =>
          appendFeed(prev, {
            id: `cmp-none-${Date.now()}`,
            kind: 'system',
            text: 'No active session to compact yet. Send a message first.',
          }),
        );
        return true;
      }
      const argTokens = trimmed.slice('/compact'.length).trim().split(/\s+/).filter(Boolean);
      let fromIndex: number | undefined;
      let upToIndex: number | undefined;
      if (argTokens.length >= 1) {
        const parsedFrom = Number(argTokens[0]);
        if (!Number.isInteger(parsedFrom) || parsedFrom < 0) {
          setFeed(prev =>
            appendFeed(prev, {
              id: `cmp-usage-${Date.now()}`,
              kind: 'system',
              text: 'Usage: /compact [fromIndex] [upToIndex] (non-negative integers)',
            }),
          );
          return true;
        }
        fromIndex = parsedFrom;
      }
      if (argTokens.length >= 2) {
        const parsedTo = Number(argTokens[1]);
        if (!Number.isInteger(parsedTo) || parsedTo < 0) {
          setFeed(prev =>
            appendFeed(prev, {
              id: `cmp-usage2-${Date.now()}`,
              kind: 'system',
              text: 'Usage: /compact [fromIndex] [upToIndex] (non-negative integers)',
            }),
          );
          return true;
        }
        upToIndex = parsedTo;
      }
      try {
        const priorEvents = await controller.store.readSessionRaw(controller.coder.id, activeSid);
        const messages = sessionEventsToChatMessages(priorEvents);
        if (messages.length === 0) {
          setFeed(prev =>
            appendFeed(prev, {
              id: `cmp-empty-${Date.now()}`,
              kind: 'system',
              text: 'Current session has no messages to compact.',
            }),
          );
          return true;
        }
        const beforeTokens = estimateTokens(messages);
        const result = await compactMessagesRange(messages, {
          ...(fromIndex !== undefined ? { fromIndex } : {}),
          ...(upToIndex !== undefined ? { upToIndex } : {}),
        });
        if (result.compactedCount === 0) {
          setFeed(prev =>
            appendFeed(prev, {
              id: `cmp-noop-${Date.now()}`,
              kind: 'system',
              text: `Nothing compacted (range empty or out of bounds; session has ${messages.length} message(s)).`,
            }),
          );
          return true;
        }
        const afterTokens = estimateTokens(result.messages);
        const nextEvents = chatMessagesToSessionEvents(
          result.messages,
          result.compactedCount,
          afterTokens,
          result.summary,
        );
        await controller.store.replaceSessionMessages(activeSid, nextEvents, controller.coder.id);
        const ctxWindow = getModelContextWindow(activeModelName);
        const nextFill = computeContextFill(afterTokens, ctxWindow);
        setLiveUsage(prev => ({ ...prev, contextFill: nextFill }));
        const previewLines = result.summary
          .split('\n')
          .map(l => l.trim())
          .filter(Boolean)
          .slice(0, 3)
          .map(l => `  ${l.slice(0, 120)}`);
        setFeed(prev =>
          appendFeed(prev, {
            id: `cmp-ok-${Date.now()}`,
            kind: 'system',
            text: [
              `Compacted ${result.compactedCount} message(s): ~${beforeTokens.toLocaleString()} → ~${afterTokens.toLocaleString()} tokens (${nextFill.percent.toFixed(1)}% of ${formatCompactTokens(ctxWindow)} window).`,
              ...previewLines,
            ].join('\n'),
          }),
        );
      } catch (err) {
        setFeed(prev =>
          appendFeed(prev, {
            id: `cmp-err-${Date.now()}`,
            kind: 'system',
            text: `Compaction failed: ${err instanceof Error ? err.message : String(err)}`,
          }),
        );
      }
      return true;
    }

    if (trimmed === '/diff') {
      try {
        const status = await getGitStatusDetailed(controller.workspace.root);
        const branchDisplay = status.detached
          ? `detached@${status.headCommit?.slice(0, 8) ?? '?'}`
          : status.branch || '(unknown)';
        const syncParts: string[] = [];
        if (status.upstream) syncParts.push(`→ ${status.upstream}`);
        if (status.ahead > 0) syncParts.push(`↑${status.ahead}`);
        if (status.behind > 0) syncParts.push(`↓${status.behind}`);
        const header = `Git: ${branchDisplay}${syncParts.length ? ` (${syncParts.join(' ')})` : ''} · ${status.clean ? 'clean' : `${status.files.length} changed`}`;
        if (status.clean) {
          setFeed(prev => appendFeed(prev, { id: `diff-${Date.now()}`, kind: 'system', text: `${header}\n  Working tree clean.` }));
          return true;
        }
        const counts = [
          `Staged: ${status.staged.length}`,
          `Unstaged: ${status.unstaged.length}`,
          `Untracked: ${status.untracked.length}`,
          ...(status.conflicted.length > 0 ? [`Conflicted: ${status.conflicted.length}`] : []),
        ].join(' · ');
        const maxFiles = 20;
        const fileLines = status.files.slice(0, maxFiles).map(f => {
          const code = (f.statusCode || '??').padEnd(2);
          const displayPath = f.oldPath ? `${f.oldPath} → ${f.path}` : f.path;
          return `  ${code} ${displayPath}`;
        });
        if (status.files.length > maxFiles) {
          fileLines.push(`  … and ${status.files.length - maxFiles} more file(s)`);
        }
        setFeed(prev =>
          appendFeed(prev, {
            id: `diff-${Date.now()}`,
            kind: 'system',
            text: [header, counts, ...fileLines].join('\n'),
          }),
        );
      } catch (err) {
        setFeed(prev =>
          appendFeed(prev, {
            id: `diff-err-${Date.now()}`,
            kind: 'system',
            text: `Git status unavailable: ${err instanceof Error ? err.message : String(err)}`,
          }),
        );
      }
      return true;
    }

    if (trimmed === '/worktrees') {
      try {
        const worktrees = await listWorktrees(controller.workspace.root);
        if (worktrees.length === 0) {
          setFeed(prev => appendFeed(prev, { id: `wt-${Date.now()}`, kind: 'system', text: 'No git worktrees found.' }));
          return true;
        }
        const lines = worktrees.map(wt => {
          const marker = wt.isMain ? '★' : '•';
          const branch = wt.branch ?? (wt.detached ? 'detached' : '(bare)');
          const sha = wt.head ? wt.head.slice(0, 8) : '';
          const flags: string[] = [];
          if (wt.isMain) flags.push('main');
          if (wt.bare) flags.push('bare');
          if (wt.locked) flags.push('locked');
          if (wt.prunable) flags.push('prunable');
          const flagText = flags.length > 0 ? ` [${flags.join(', ')}]` : '';
          return `  ${marker} ${branch}${sha ? ` @ ${sha}` : ''}${flagText} — ${wt.path}`;
        });
        setFeed(prev =>
          appendFeed(prev, {
            id: `wt-${Date.now()}`,
            kind: 'system',
            text: [`Git Worktrees (${worktrees.length}):`, ...lines].join('\n'),
          }),
        );
      } catch (err) {
        setFeed(prev =>
          appendFeed(prev, {
            id: `wt-err-${Date.now()}`,
            kind: 'system',
            text: `Worktrees unavailable: ${err instanceof Error ? err.message : String(err)}`,
          }),
        );
      }
      return true;
    }

    if (trimmed === '/usage') {
      try {
        const activeSid = sessionIdRef.current;
        const [persistedSession, workspaceSummary] = await Promise.all([
          activeSid ? controller.store.getSessionUsage(activeSid).catch(() => undefined) : Promise.resolve(undefined),
          controller.store.getWorkspaceUsageSummary().catch(() => undefined),
        ]);

        const inputTokens = persistedSession ? persistedSession.inputTokens : liveUsageRef.current.inputTokens;
        const outputTokens = persistedSession ? persistedSession.outputTokens : liveUsageRef.current.outputTokens;
        const cacheReadTokens = persistedSession ? persistedSession.cacheReadTokens : liveUsageRef.current.cacheReadTokens;
        const cacheCreationTokens = persistedSession ? persistedSession.cacheCreationTokens : liveUsageRef.current.cacheCreationTokens;
        const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens;
        const effectiveModel = persistedSession?.model || activeModelName || 'unknown';
        const cost = estimateUsageCost(effectiveModel, {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheCreationTokens,
        });
        const totalUsd = cost.known
          ? cost.totalUsd
          : (persistedSession?.estimatedUsd ?? liveUsageRef.current.estimatedUsd);

        let estimatedContextTokens = liveUsageRef.current.contextFill?.usedTokens ?? 0;
        if (activeSid) {
          const priorEvents = await controller.store.readSessionRaw(controller.coder.id, activeSid).catch(() => []);
          const msgs = sessionEventsToChatMessages(priorEvents);
          if (msgs.length > 0) {
            estimatedContextTokens = Math.max(estimatedContextTokens, estimateTokens(msgs));
          }
        }
        if (estimatedContextTokens === 0 && (inputTokens > 0 || outputTokens > 0)) {
          estimatedContextTokens = inputTokens + outputTokens;
        }
        const ctxWindow = getModelContextWindow(effectiveModel);
        const fill = computeContextFill(estimatedContextTokens, ctxWindow);

        const lines = [
          `Usage (${activeSid ? `session ${activeSid.slice(0, 8)}` : 'no active session'} · model=${effectiveModel}):`,
          `  Tokens:  in=${inputTokens.toLocaleString()} · out=${outputTokens.toLocaleString()} · cache_read=${cacheReadTokens.toLocaleString()}${cacheCreationTokens > 0 ? ` · cache_write=${cacheCreationTokens.toLocaleString()}` : ''} · total=${totalTokens.toLocaleString()}`,
          `  Cost:    ${formatUsd(totalUsd)}${cost.known ? ` (in=${formatUsd(cost.inputUsd)} · out=${formatUsd(cost.outputUsd)}${cost.cacheReadUsd + cost.cacheWriteUsd > 0 ? ` · cache=${formatUsd(cost.cacheReadUsd + cost.cacheWriteUsd)}` : ''} · rate=${cost.matchedModel})` : ' (unpriced model)'}`,
          `  Context: ${fill.percent.toFixed(1)}% [${fill.status}] (~${fill.usedTokens.toLocaleString()} / ${fill.contextWindow.toLocaleString()} tokens)`,
        ];
        if (workspaceSummary && workspaceSummary.sessionCount > 0) {
          lines.push(
            `  Workspace total (${workspaceSummary.sessionCount} session${workspaceSummary.sessionCount === 1 ? '' : 's'}): ${workspaceSummary.totalTokens.toLocaleString()} tokens · ${formatUsd(workspaceSummary.estimatedUsd)}`,
          );
        }
        setLiveUsage({
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheCreationTokens,
          estimatedUsd: totalUsd,
          contextFill: fill,
        });
        setFeed(prev => appendFeed(prev, { id: `usage-${Date.now()}`, kind: 'system', text: lines.join('\n') }));
      } catch (err) {
        setFeed(prev =>
          appendFeed(prev, {
            id: `usage-err-${Date.now()}`,
            kind: 'system',
            text: `Usage query failed: ${err instanceof Error ? err.message : String(err)}`,
          }),
        );
      }
      return true;
    }

    if (trimmed === '/subagents') {
      try {
        const liveRuns: SubagentRunRecord[] = controller.listSubagentRuns();
        const persistedRuns: PersistedSubagentRun[] = await controller.store.listSubagentRuns(undefined, 25).catch(() => []);
        type UnifiedRun = {
          runId: string;
          name: string;
          displayName?: string;
          status: string;
          goal: string;
          turns?: number;
          activeTool?: string;
          model?: string;
          worktreePath?: string;
          updatedAt: string;
          error?: string;
        };
        const byId = new Map<string, UnifiedRun>();
        for (const p of persistedRuns) {
          byId.set(p.id, {
            runId: p.id,
            name: p.subagentName,
            status: p.status,
            goal: p.goal,
            worktreePath: p.worktreePath,
            updatedAt: p.updatedAt,
          });
        }
        for (const r of liveRuns) {
          byId.set(r.runId, {
            runId: r.runId,
            name: r.name,
            displayName: r.displayName,
            status: r.status,
            goal: r.goal,
            turns: r.turns,
            activeTool: r.activeTool,
            model: r.model,
            worktreePath: r.worktreePath,
            updatedAt: r.updatedAt,
            error: r.error,
          });
        }
        const combined = [...byId.values()].sort((a, b) => {
          if (a.status === 'running' && b.status !== 'running') return -1;
          if (b.status === 'running' && a.status !== 'running') return 1;
          return b.updatedAt.localeCompare(a.updatedAt);
        });
        const runningCount = combined.filter(r => r.status === 'running').length;
        setActiveSubagentCount(runningCount);
        if (combined.length === 0) {
          setFeed(prev => appendFeed(prev, { id: `sub-${Date.now()}`, kind: 'system', text: 'No subagent runs found.' }));
          return true;
        }
        const rows = combined.slice(0, 15).map(r => {
          const title = r.displayName && r.displayName !== r.name ? `${r.displayName} (${r.name})` : r.name;
          const metaParts: string[] = [formatSubagentStatus(r.status)];
          if (typeof r.turns === 'number') metaParts.push(`${r.turns}t`);
          if (r.activeTool && r.status === 'running') metaParts.push(`tool=${r.activeTool}`);
          if (r.model) metaParts.push(`model=${r.model}`);
          if (r.worktreePath) metaParts.push(`wt=${basename(r.worktreePath)}`);
          const goalSnippet = r.goal.replace(/\s+/g, ' ').trim().slice(0, 80);
          const errSnippet = r.error ? ` — err: ${r.error.slice(0, 60)}` : '';
          return `  ${r.runId.slice(0, 8)} ${title} [${metaParts.join(' · ')}]: ${goalSnippet}${errSnippet}`;
        });
        if (combined.length > 15) {
          rows.push(`  … and ${combined.length - 15} more run(s)`);
        }
        setFeed(prev =>
          appendFeed(prev, {
            id: `sub-${Date.now()}`,
            kind: 'system',
            text: [`Subagents (${runningCount} active, ${combined.length} total):`, ...rows].join('\n'),
          }),
        );
      } catch (err) {
        setFeed(prev =>
          appendFeed(prev, {
            id: `sub-err-${Date.now()}`,
            kind: 'system',
            text: `Subagents query failed: ${err instanceof Error ? err.message : String(err)}`,
          }),
        );
      }
      return true;
    }

    if (trimmed === '/thinking' || trimmed === '/think') {
      openThinkingPicker();
      return true;
    }

    if (trimmed.startsWith('/thinking ') || trimmed.startsWith('/think ')) {
      const rawLevel = trimmed.replace(/^\/think(?:ing)?\s+/, '').trim();
      const normalized = normalizeThinkingLevel(rawLevel);
      if (!normalized) {
        setFeed(prev =>
          appendFeed(prev, {
            id: `t-err-${Date.now()}`,
            kind: 'system',
            text: `Invalid thinking level "${rawLevel}". Valid levels: ${THINKING_LEVELS.join(', ')}`,
          }),
        );
        return true;
      }
      setThinkingLevel(normalized);
      setFeed(prev =>
        appendFeed(prev, {
          id: `t-set-${Date.now()}`,
          kind: 'system',
          text: `Thinking level set to: ${THINKING_LEVEL_LABELS[normalized]} (${normalized})`,
        }),
      );
      return true;
    }

    if (trimmed === '/model' || trimmed === '/models') {
      if (models.length === 0) {
        await refreshModels({ preserveSelection: true });
      }
      openModelPicker();
      return true;
    }

    if (trimmed.startsWith('/model ') || trimmed.startsWith('/models ')) {
      const rest = trimmed.replace(/^\/models?\s+/, '').trim();
      const parts = rest.split(/\s+/);
      const sub = parts[0]?.toLowerCase() ?? '';

      if (sub === 'list') {
        const snap = await controller.listConfiguredModels();
        setModels(snap.models);
        const lines = snap.models.map(m => {
          const star = m.id === activeModel?.id ? '▶' : m.isDefault ? '★' : ' ';
          const status = m.configured ? 'ready' : 'needs key';
          const think = m.defaultThinking ? ` think=${m.defaultThinking}` : '';
          return ` ${star} ${m.id} — ${m.label} [${m.provider}${m.model ? `:${m.model}` : ''}${think}] (${status})`;
        });
        setFeed(prev => appendFeed(prev, { id: `mlist-${Date.now()}`, kind: 'system', text: lines.join('\n') || 'No models configured.' }));
        return true;
      }

      if (sub === 'add') {
        const [, id, provider, modelName, baseUrl] = parts;
        const validProviders: ProviderKind[] = ['openai', 'anthropic', 'claude-cli', 'codex-cli'];
        if (!id || !provider || !validProviders.includes(provider as ProviderKind)) {
          setFeed(prev =>
            appendFeed(prev, {
              id: `madd-usage-${Date.now()}`,
              kind: 'system',
              text: 'Usage: /model add <id> <openai|anthropic|claude-cli|codex-cli> <model> [baseUrl]',
            }),
          );
          return true;
        }
        try {
          const { profile } = await controller.upsertModelProfile({
            id,
            provider: provider as ProviderKind,
            model: modelName ?? '',
            ...(baseUrl ? { baseUrl } : {}),
          });
          await refreshModels({ preserveSelection: true });
          setSelectedModelId(profile.id);
          setFeed(prev =>
            appendFeed(prev, {
              id: `madd-ok-${Date.now()}`,
              kind: 'system',
              text: `Added & selected model "${profile.id}" (${profile.label}).`,
            }),
          );
        } catch (err) {
          setFeed(prev =>
            appendFeed(prev, {
              id: `madd-err-${Date.now()}`,
              kind: 'system',
              text: `Failed to add model: ${err instanceof Error ? err.message : String(err)}`,
            }),
          );
        }
        return true;
      }

      if (sub === 'remove' || sub === 'rm' || sub === 'delete') {
        const targetId = parts[1];
        if (!targetId) {
          setFeed(prev => appendFeed(prev, { id: `mrm-usage-${Date.now()}`, kind: 'system', text: 'Usage: /model remove <id>' }));
          return true;
        }
        const { removed } = await controller.deleteModelProfile(targetId);
        await refreshModels({ preserveSelection: true });
        setFeed(prev =>
          appendFeed(prev, {
            id: `mrm-${Date.now()}`,
            kind: 'system',
            text: removed ? `Removed model "${targetId}".` : `Model "${targetId}" not found.`,
          }),
        );
        return true;
      }

      if (sub === 'default' || sub === 'use') {
        const targetId = parts[1];
        if (!targetId) {
          setFeed(prev => appendFeed(prev, { id: `mdef-usage-${Date.now()}`, kind: 'system', text: 'Usage: /model default <id>' }));
          return true;
        }
        try {
          await controller.setDefaultModelProfile(targetId);
          await refreshModels({ preserveSelection: true });
          setSelectedModelId(targetId);
          setFeed(prev => appendFeed(prev, { id: `mdef-${Date.now()}`, kind: 'system', text: `Default model set to "${targetId}".` }));
        } catch (err) {
          setFeed(prev => appendFeed(prev, { id: `mdef-err-${Date.now()}`, kind: 'system', text: err instanceof Error ? err.message : String(err) }));
        }
        return true;
      }

      // Direct switch: match by id, wire model name, or case-insensitive label
      const q = rest.toLowerCase();
      const matched =
        models.find(m => m.id.toLowerCase() === q)
        ?? models.find(m => m.model.toLowerCase() === q)
        ?? models.find(m => m.label.toLowerCase().includes(q));
      if (matched) {
        selectModelProfile(matched);
      } else {
        const available = models.map(m => m.id).join(', ') || '(none)';
        setFeed(prev =>
          appendFeed(prev, {
            id: `m-nf-${Date.now()}`,
            kind: 'system',
            text: `No configured model matching "${rest}". Available: ${available}. Use /model add to configure another.`,
          }),
        );
      }
      return true;
    }

    return false;
  }, [activeModel?.id, activeModelName, controller, mode, models, openModelPicker, openThinkingPicker, refreshModels, refreshView, selectModelProfile, switchMode]);

  useInput((ch, key) => {
    if (key.ctrl && ch === 'c') {
      exit();
      return;
    }

    // Handle active Grantbound approval modal (FIFO queue prevents concurrent approval deadlock)
    if (pendingApproval) {
      const scope = deriveApprovalScope(pendingApproval);
      const resolveSafe = (p: Promise<unknown>) => {
        setConfirmTurboForRequestId(null);
        void p.catch(err => {
          setFeed(prev => appendFeed(prev, { id: `appr-err-${Date.now()}`, kind: 'system', text: `Approval error: ${err instanceof Error ? err.message : String(err)}` }));
        });
      };
      if (ch === 'y' || ch === 'Y') {
        resolveSafe(controller.resolveApproval(pendingApproval.requestId, { approved: true }));
      } else if ((ch === 'a' || ch === 'A') && scope.canAlwaysAllow) {
        resolveSafe(controller.resolveApproval(pendingApproval.requestId, {
          approved: true,
          alwaysAllow: 'session',
          ...(scope.commandPrefix ? { commandPrefix: scope.commandPrefix } : {}),
          ...(scope.pathPrefix ? { pathPrefix: scope.pathPrefix } : {}),
        }));
      } else if ((ch === 'w' || ch === 'W') && scope.canAlwaysAllow) {
        resolveSafe(controller.resolveApproval(pendingApproval.requestId, {
          approved: true,
          alwaysAllow: 'workspace',
          ...(scope.commandPrefix ? { commandPrefix: scope.commandPrefix } : {}),
          ...(scope.pathPrefix ? { pathPrefix: scope.pathPrefix } : {}),
        }));
      } else if ((ch === 't' || ch === 'T') && !scope.escalatedByUntrustedInput) {
        if (confirmTurboForRequestId === pendingApproval.requestId) {
          switchMode('turbo');
          resolveSafe(controller.resolveApproval(pendingApproval.requestId, { approved: true }));
        } else {
          setConfirmTurboForRequestId(pendingApproval.requestId);
        }
      } else if (ch === 'n' || ch === 'N' || key.escape) {
        resolveSafe(controller.resolveApproval(pendingApproval.requestId, { approved: false, reason: 'Denied in TUI' }));
      } else {
        setConfirmTurboForRequestId(null);
      }
      return;
    }

    // Interactive Model / Thinking Level Picker overlay
    if (pickerMode) {
      const total = pickerMode === 'model' ? models.length : THINKING_LEVELS.length;
      if (key.escape || (key.ctrl && ch === 'o' && pickerMode === 'model')) {
        setPickerMode(null);
        return;
      }
      if (key.upArrow || ch === 'k') {
        if (total > 0) setPickerIndex(i => (i - 1 + total) % total);
        return;
      }
      if (key.downArrow || ch === 'j') {
        if (total > 0) setPickerIndex(i => (i + 1) % total);
        return;
      }
      if (/^[1-9]$/.test(ch)) {
        const idx = Number(ch) - 1;
        if (idx < total) {
          if (pickerMode === 'model') {
            const chosen = models[idx];
            if (chosen) selectModelProfile(chosen);
          } else {
            const chosen = THINKING_LEVELS[idx];
            if (chosen) {
              setThinkingLevel(chosen);
              setFeed(prev =>
                appendFeed(prev, {
                  id: `t-pick-${Date.now()}`,
                  kind: 'system',
                  text: `Thinking level set to: ${THINKING_LEVEL_LABELS[chosen]} (${chosen})`,
                }),
              );
            }
          }
          setPickerMode(null);
        }
        return;
      }
      if (key.return) {
        if (pickerMode === 'model') {
          const chosen = models[pickerIndex];
          if (chosen) selectModelProfile(chosen);
        } else {
          const chosen = THINKING_LEVELS[pickerIndex];
          if (chosen) {
            setThinkingLevel(chosen);
            setFeed(prev =>
              appendFeed(prev, {
                id: `t-pick-${Date.now()}`,
                kind: 'system',
                text: `Thinking level set to: ${THINKING_LEVEL_LABELS[chosen]} (${chosen})`,
              }),
            );
          }
        }
        setPickerMode(null);
        return;
      }
      return;
    }

    if (key.escape && busy && sessionIdRef.current) {
      controller.cancelSession(sessionIdRef.current);
      setBusy(false);
      setStreamingThinking(false);
      setFeed(prev => appendFeed(prev, { id: `cancel-${Date.now()}`, kind: 'system', text: 'Cancelled active run.' }));
      return;
    }

    if (key.tab) {
      setShowInspector(prev => !prev);
      return;
    }

    if (key.ctrl && ch === 'o' && !busy) {
      openModelPicker();
      return;
    }

    if (key.ctrl && ch === 't' && !busy) {
      cycleThinkingLevel();
      return;
    }

    if (key.ctrl && ch === 'u') {
      const reversible = [...receipts].reverse().find(r => r.reversibleBy && r.status === 'succeeded' && !r.reversedAt);
      if (reversible) {
        void controller.reverseReceipt(reversible.id)
          .then(rev => {
            setFeed(prev => appendFeed(prev, { id: `undo-${Date.now()}`, kind: 'system', text: `Undo ${reversible.capability}: ${rev.status}` }));
            void refreshView();
          })
          .catch(err => {
            setFeed(prev => appendFeed(prev, { id: `undo-err-${Date.now()}`, kind: 'system', text: `Undo failed: ${err instanceof Error ? err.message : String(err)}` }));
          });
      }
      return;
    }

    if (key.return) {
      const trimmed = input.trim();
      if (!trimmed || busy) return;
      setInput('');
      if (trimmed.startsWith('/')) {
        void handleSlashCommand(trimmed).then(handled => {
          if (!handled) {
            setFeed(prev => appendFeed(prev, { id: `cmd-unk-${Date.now()}`, kind: 'system', text: `Unknown command "${trimmed.split(/\s+/)[0]}". Type /help for commands.` }));
          }
        });
        return;
      }
      const msgMeta = formatMessageMeta(activeModel?.label, thinkingLevel);
      setFeed(prev => appendFeed(prev, { id: `u-${Date.now()}`, kind: 'user', text: trimmed, meta: msgMeta }));
      setBusy(true);
      try {
        const { sessionId: activeSid, promise } = controller.startMessage({
          prompt: trimmed,
          sessionId,
          modelId: activeModel?.id,
          thinkingLevel,
        });
        if (!sessionId) setSessionId(activeSid);
        promise.catch(() => {});
      } catch (err) {
        setBusy(false);
        setFeed(prev => appendFeed(prev, { id: `start-err-${Date.now()}`, kind: 'system', text: `Error: ${err instanceof Error ? err.message : String(err)}` }));
      }
      return;
    }

    if (key.backspace || key.delete) {
      setInput(prev => prev.slice(0, -1));
      return;
    }
    if (!key.ctrl && !key.meta && ch) {
      setInput(prev => prev + ch);
    }
  });

  const pendingScope = pendingApproval ? deriveApprovalScope(pendingApproval) : null;
  const pendingSubagent = pendingApproval ? extractSubagentApprovalMeta(pendingApproval) : null;
  const activeModelDisplay = activeModel ? activeModel.label : 'Unconfigured';
  const modeBadge = getModeBadge(mode);
  const totalTokens = liveUsage.inputTokens + liveUsage.outputTokens + liveUsage.cacheReadTokens + liveUsage.cacheCreationTokens;
  const liveCostEstimate = estimateUsageCost(activeModelName, {
    inputTokens: liveUsage.inputTokens,
    outputTokens: liveUsage.outputTokens,
    cacheReadTokens: liveUsage.cacheReadTokens,
    cacheCreationTokens: liveUsage.cacheCreationTokens,
  });
  const displayUsd = liveUsage.estimatedUsd > 0 ? liveUsage.estimatedUsd : liveCostEstimate.totalUsd;
  const effectiveContextFill = liveUsage.contextFill
    ?? computeContextFill(liveUsage.inputTokens + liveUsage.outputTokens, getModelContextWindow(activeModelName));
  const contextFillColor =
    effectiveContextFill.status === 'critical'
      ? 'red'
      : effectiveContextFill.status === 'warn'
        ? 'yellow'
        : effectiveContextFill.percent > 0
          ? 'green'
          : 'gray';

  return (
    <Box flexDirection="column" padding={1} gap={1}>
      {/* Status Bar */}
      <Box flexDirection="column" borderStyle="single" borderColor={modeBadge.readOnly ? (modeBadge.backgroundColor ?? 'cyan') : 'cyan'} paddingX={1}>
        <Box justifyContent="space-between" gap={2}>
          <Box gap={1}>
            <Text bold color="cyan">Grantbound Agent Harness TUI</Text>
            <Text color={modeBadge.color} backgroundColor={modeBadge.backgroundColor} bold={modeBadge.bold}>
              {modeBadge.label}
            </Text>
          </Box>
          <Box gap={2}>
            <Text color={activeModel?.configured ? 'magenta' : 'red'}>model={activeModelDisplay}</Text>
            <Text color={thinkingLevel === 'off' ? 'gray' : thinkingLevel === 'default' ? 'cyan' : 'blue'}>
              think={THINKING_LEVEL_LABELS[thinkingLevel]}
            </Text>
            <Text dimColor>[Tab: {showInspector ? 'Hide' : 'Show'} Inspector]</Text>
          </Box>
        </Box>
        <Box justifyContent="space-between" gap={2}>
          <Box gap={2}>
            <Text color={totalTokens > 0 ? 'white' : 'gray'}>
              tok={formatCompactTokens(totalTokens)}
              {totalTokens > 0 ? ` (${formatCompactTokens(liveUsage.inputTokens)}in/${formatCompactTokens(liveUsage.outputTokens)}out${liveUsage.cacheReadTokens > 0 ? `/${formatCompactTokens(liveUsage.cacheReadTokens)}c` : ''})` : ''}
            </Text>
            <Text color={displayUsd > 0 ? 'green' : 'gray'}>cost={formatUsd(displayUsd)}</Text>
            <Text color={contextFillColor} bold={effectiveContextFill.status === 'critical'}>
              ctx={effectiveContextFill.percent.toFixed(0)}%
            </Text>
            {activeSubagentCount > 0 && (
              <Text bold color="magenta">subagents={activeSubagentCount} active</Text>
            )}
          </Box>
          <Box gap={2}>
            <Text dimColor>{policyVersion}</Text>
            <Text dimColor>receipts={receipts.length}</Text>
          </Box>
        </Box>
      </Box>

      {/* Main Content + Optional Grantbound Inspector */}
      <Box gap={1}>
        <Box flexDirection="column" flexGrow={1} gap={1}>
          {feed.slice(-14).map(item => (
            <Box key={item.id} flexDirection="column">
              {item.meta && (item.kind === 'user' || item.kind === 'assistant') && (
                <Text dimColor>  [{sanitizeTerminalText(item.meta)}]</Text>
              )}
              <Text color={item.kind === 'user' ? 'green' : item.kind === 'tool' ? 'yellow' : item.kind === 'system' ? 'gray' : 'white'}>
                {item.kind === 'user' ? '> ' : ''}{sanitizeTerminalText(item.text)}
              </Text>
            </Box>
          ))}
          {streamingThinking && !streamingText && (
            <Box>
              <Text color="blue" dimColor>Thinking ({THINKING_LEVEL_LABELS[thinkingLevel]})…</Text>
            </Box>
          )}
          {streamingText && (
            <Box>
              <Text color="white">{sanitizeTerminalText(streamingText)}▌</Text>
            </Box>
          )}
        </Box>

        {showInspector && view && (
          <Box width={46} borderStyle="round" borderColor="gray" paddingX={1} flexDirection="column" gap={1}>
            {inkAuthorizedViewRenderer.render(view, { compact: true, mode }) as React.ReactNode}
            <Text dimColor>Press [Ctrl+U] to undo latest reversible receipt</Text>
          </Box>
        )}
      </Box>

      {/* Interactive Model Picker Overlay */}
      {pickerMode === 'model' && !pendingApproval && (
        <Box flexDirection="column" borderStyle="round" borderColor="magenta" paddingX={1} paddingY={0}>
          <Text bold color="magenta">Select Model for Next Message (↑/↓ or 1-9, Enter to confirm, Esc to cancel)</Text>
          {models.length === 0 ? (
            <Text dimColor>No configured models. Add one with `/model add &lt;id&gt; &lt;provider&gt; &lt;model&gt;` or `grantbound models add`.</Text>
          ) : (
            models.map((m, idx) => {
              const focused = idx === pickerIndex;
              const isCurrent = m.id === activeModel?.id;
              return (
                <Text key={m.id} color={focused ? 'magenta' : isCurrent ? 'cyan' : 'white'} bold={focused}>
                  {focused ? '❯ ' : '  '}{idx + 1}. {m.label} [{m.provider}{m.model ? ` · ${m.model}` : ''}]
                  {m.defaultThinking ? ` · think:${m.defaultThinking}` : ''}
                  {m.isDefault ? ' ★' : ''}
                  {m.configured ? '' : ' (needs key)'}
                </Text>
              );
            })
          )}
          <Text dimColor>Tip: Add models with `/model add &lt;id&gt; &lt;provider&gt; &lt;model&gt; [baseUrl]` or `grantbound models add`</Text>
        </Box>
      )}

      {/* Interactive Thinking Level Picker Overlay */}
      {pickerMode === 'thinking' && !pendingApproval && (
        <Box flexDirection="column" borderStyle="round" borderColor="blue" paddingX={1} paddingY={0}>
          <Text bold color="blue">Select Thinking Level for Next Message (↑/↓ or 1-6, Enter to confirm, Esc to cancel)</Text>
          {THINKING_LEVELS.map((lvl, idx) => {
            const focused = idx === pickerIndex;
            const isCurrent = lvl === thinkingLevel;
            return (
              <Text key={lvl} color={focused ? 'blue' : isCurrent ? 'cyan' : 'white'} bold={focused}>
                {focused ? '❯ ' : '  '}{idx + 1}. {THINKING_LEVEL_LABELS[lvl]} ({lvl}){isCurrent ? ' ✓' : ''}
              </Text>
            );
          })}
        </Box>
      )}

      {/* Grantbound Approval Modal */}
      {pendingApproval && (
        <Box flexDirection="column" borderStyle="double" borderColor={pendingScope?.escalatedByUntrustedInput ? 'red' : pendingSubagent?.subagentName ? 'magenta' : 'yellow'} padding={1} gap={1}>
          <Box gap={1} flexWrap="wrap">
            {pendingScope?.escalatedByUntrustedInput && (
              <Text bold backgroundColor="red" color="white">
                {' '}UNTRUSTED EXTERNAL INPUT ACTIVE{' '}
              </Text>
            )}
            {pendingSubagent?.subagentName && (
              <Text bold backgroundColor="magenta" color="white">
                {' '}SUBAGENT: {sanitizeTerminalText(pendingSubagent.subagentDisplayName ?? pendingSubagent.subagentName)}
                {pendingSubagent.subagentDisplayName && pendingSubagent.subagentDisplayName !== pendingSubagent.subagentName
                  ? ` (${sanitizeTerminalText(pendingSubagent.subagentName)})`
                  : ''}{' '}
              </Text>
            )}
            <Text bold color="yellow">
              Grantbound Approval Required: {sanitizeTerminalText(pendingApproval.capability.id)} ({pendingApproval.preview.risk} risk)
            </Text>
            {approvalQueue.length > 1 && (
              <Text dimColor>(+{approvalQueue.length - 1} queued)</Text>
            )}
          </Box>
          {pendingScope?.escalatedByPromptInjection ? (
            <Text color="red">
              Prompt injection detected{pendingApproval.promptInjectionReasons?.length ? ` (${sanitizeTerminalText(pendingApproval.promptInjectionReasons.join(', '))})` : ''} — escalated for human review. Persistent allowlists and Turbo mode are disabled.
            </Text>
          ) : pendingScope?.escalatedByUntrustedInput ? (
            <Text color="red">
              Escalated for human review after reading untrusted external content. Persistent allowlists and Turbo mode are disabled.
            </Text>
          ) : null}
          <Text dimColor>
            Format: {pendingApproval.preview.uiHints?.previewFormat ?? 'json'} · Side effects: {pendingApproval.preview.sideEffects.join(', ') || 'none'}
            {pendingSubagent?.subagentRunId ? ` · Subagent run: ${sanitizeTerminalText(pendingSubagent.subagentRunId)}` : ''}
          </Text>
          <Text>{formatApprovalPreview(pendingApproval)}</Text>
          {confirmTurboForRequestId === pendingApproval.requestId && !pendingScope?.escalatedByUntrustedInput && (
            <Text bold color="red">
              Press [t] again to CONFIRM switching to TURBO mode (auto-approves mutating tools), or press any other key to cancel.
            </Text>
          )}
          <Text color="cyan">
            [y] Approve once
            {pendingScope?.canAlwaysAllow ? `  [a] Allow ${pendingScope.label} (session)  [w] Persist ${pendingScope.label}` : ''}
            {!pendingScope?.escalatedByUntrustedInput ? '  [t] Turbo mode (2x)' : ''}
            {'  [n] Deny'}
          </Text>
        </Box>
      )}

      {/* Prompt Input + Model/Thinking Shortcut Bar */}
      {!pendingApproval && (
        <Box flexDirection="column">
          <Box borderStyle="round" borderColor={busy ? 'gray' : 'green'} paddingX={1}>
            <Text color="green">{busy ? '… ' : '❯ '}</Text>
            <Text>{input}</Text>
          </Box>
          <Box justifyContent="space-between" paddingX={1}>
            <Text dimColor>
              [Ctrl+O] Model: {activeModelDisplay} ({models.length})  ·  [Ctrl+T] Thinking: {THINKING_LEVEL_LABELS[thinkingLevel]}
            </Text>
            <Text dimColor>/plan · /diff · /usage · /compact · /subagents · /help</Text>
          </Box>
        </Box>
      )}
    </Box>
  );
}
