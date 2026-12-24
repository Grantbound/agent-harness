import { createHash, randomBytes } from 'node:crypto';
import type {
  ActorType,
  AuthorizedCapability,
  Grantbound,
  Confirmation,
  ProgressChunk,
  Receipt,
  Subject,
} from '@grantbound/core';
import type { AtifTrajectoryWriter } from './atif.js';
import type { CheckpointManager } from './checkpoints.js';
import { compactMessages, estimateTokens } from './compaction.js';
import type { ChatMessage, ToolCall } from './context.js';
import { buildSystemPrompt } from './context.js';
import type { HarnessState } from './harness-state.js';
import {
  computeContextFill,
  estimateUsageCost,
  getModelContextWindow,
  type ContextFillResult,
  type ModelPricingRate,
} from './pricing.js';
import type { ChatMessageDocument, LanguageModel, TokenUsage, ToolSpec } from './provider.js';
import { detectPromptInjectionInValue, PROMPT_INJECTION_PROVENANCE } from './prompt-injection.js';
import { redactSecretPatterns, type SecretManager } from './secrets.js';
import { nowIso, SessionLog, type SessionEvent } from './session.js';
import type { Workspace } from './workspace.js';

const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F]/g;

/**
 * Wrap untrusted external tool output inside randomized per-call boundary markers so embedded
 * prompt-injection payloads cannot spoof system/user turns or close the data fence.
 */
export function wrapUntrustedToolOutput(content: string, source: string): string {
  const nonce = randomBytes(8).toString('hex');
  const safeSource = source.replace(/[^a-zA-Z0-9._:-]/g, '_');
  const cleaned = content
    .replace(BIDI_CONTROL_RE, '')
    .replace(/<\/?untrusted_tool_output\b[^>]*>/gi, '[escaped_tag]');
  return `<untrusted_tool_output source="${safeSource}" nonce="${nonce}">\n${cleaned}\n</untrusted_tool_output nonce="${nonce}">`;
}

function redactUnknownForLog(value: unknown, secrets?: SecretManager): unknown {
  const scrub = (s: string) => (secrets ? secrets.redactText(s) : redactSecretPatterns(s));
  if (typeof value === 'string') return scrub(value);
  if (Array.isArray(value)) return value.map(item => redactUnknownForLog(item, secrets));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactUnknownForLog(v, secrets);
    }
    return out;
  }
  return value;
}

const PROVENANCE_RETURNING_CAPABILITIES = new Set([
  'harness.subagent.run',
  'harness.subagent.status',
  'harness.subagent.message',
  'harness.evaluator.run',
  'harness.swarm.read',
  'harness.swarm.task_list',
]);

export interface DeferredApprovalCall {
  call: ToolCall;
  requestId: string;
  inputHash: string;
}

export interface LoopUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  estimatedUsd: number;
}

export interface LoopUsageEvent {
  turn: number;
  turnUsage?: TokenUsage & { estimatedUsd: number; contextFill: ContextFillResult };
  totalUsage: LoopUsage;
  estimatedUsd: number;
  contextFill: ContextFillResult;
}

export interface LoopResult {
  text: string;
  turns: number;
  stopReason: string;
  sessionId: string;
  usage?: LoopUsage;
  estimatedUsd?: number;
  contextFill?: ContextFillResult;
  provenance?: string[];
  deferredApprovals?: DeferredApprovalCall[];
}

export interface ApprovalRequest {
  requestId: string;
  toolCallId?: string;
  capability: AuthorizedCapability;
  input: unknown;
  inputHash: string;
  preview: { capability: string; input: unknown; sideEffects: string[]; risk: string; uiHints?: AuthorizedCapability['uiHints'] };
  obligations: AuthorizedCapability['obligations'];
  provenance?: string[];
  escalatedByUntrustedInput?: boolean;
  escalatedByPromptInjection?: boolean;
  promptInjectionReasons?: string[];
}

export type ApprovalResponse =
  | { approved: true; confirmation: Confirmation }
  | { approved: false; reason?: string; deferred?: boolean; observation?: string };

export interface LoopCallbacks {
  onTurnStart?: (turn: number) => void;
  onTurnEnd?: (
    turn: number,
    text: string,
    toolCallCount: number,
    meta?: { usage: LoopUsage; estimatedUsd: number; contextFill: ContextFillResult },
  ) => void;
  onUsage?: (event: LoopUsageEvent) => void;
  onTextDelta?: (text: string) => void;
  onReasoningDelta?: (text: string) => void;
  onToolStart?: (call: ToolCall) => void;
  onPolicyChecked?: (call: ToolCall, info: { effect: 'allow' | 'deny'; requiresApproval: boolean; reasonCode?: string }) => void;
  onToolProgress?: (callId: string, chunk: ProgressChunk) => void;
  onToolEnd?: (call: ToolCall, receipt: Receipt, observation: string) => void;
  onApprovalRequired?: (req: ApprovalRequest) => Promise<ApprovalResponse>;
  onProvenanceAdded?: (provenance: string[]) => void | Promise<void>;
}

/** Active approval-callback registry keyed by Grantbound instance & sessionId so nested subagents inherit human approval callbacks. */
const activeApprovalCallbacks = new WeakMap<Grantbound, Map<string, NonNullable<LoopCallbacks['onApprovalRequired']>>>();

export function lookupActiveApprovalCallback(
  grantbound: Grantbound,
  sessionId?: string,
): LoopCallbacks['onApprovalRequired'] | undefined {
  const bySession = activeApprovalCallbacks.get(grantbound);
  if (!bySession) return undefined;
  if (sessionId && bySession.has(sessionId)) return bySession.get(sessionId);
  return undefined;
}

export interface LifecycleHooks {
  preTool?: (call: ToolCall, input: unknown) => Promise<{ allow: boolean; reason?: string } | void>;
  postTool?: (call: ToolCall, receipt: Receipt, result: unknown) => Promise<string | void>;
  onStop?: (context: { turns: number; text: string; workspace: Workspace }) => Promise<{ allowStop: boolean; feedback?: string } | void>;
}

function toToolSpec(capability: AuthorizedCapability): ToolSpec {
  const description = capability.description
    ? `${capability.description} (${capability.risk} risk)`
    : `${capability.id} (${capability.risk} risk)`;
  return {
    name: capability.id,
    description,
    inputSchema: (capability.inputSchema ?? { type: 'object' }) as Record<string, unknown>,
  };
}

function parseArgs(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return { _invalid_json: raw };
  }
}

export function formatObservation(receipt: Receipt, result: unknown): string {
  if (receipt.status === 'succeeded') {
    const payload = result !== undefined ? result : receipt.resultSummary;
    if (typeof payload === 'string') return payload;
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const rec = payload as Record<string, unknown>;
      // Shell/exec handlers return both structured fields (for programmatic callers)
      // and a pre-formatted, truncation-capped `observation` string for the LLM.
      // Send only `observation` so stdout/stderr are not duplicated 2x and truncation holds.
      if (typeof rec.observation === 'string') return rec.observation;
      // File reads return `{ path, content }` — emit raw content directly to avoid
      // JSON-escaping newlines/quotes inside source files.
      if (typeof rec.path === 'string' && typeof rec.content === 'string' && Object.keys(rec).length === 2) {
        return rec.content;
      }
    }
    return JSON.stringify(payload ?? {});
  }
  const detail = result !== undefined ? result : (receipt.resultSummary ?? {});
  return `status=${receipt.status} reason=${receipt.decision.reasonCode} detail=${JSON.stringify(detail)}`;
}

function needsConfirmation(cap: AuthorizedCapability | undefined): boolean {
  if (!cap) return false;
  if (cap.confirmation !== 'none') return true;
  return cap.obligations.some(
    o => (o.type === 'require_confirmation' && o.mode !== 'none') || o.type === 'preview_changes' || o.type === 'human_review',
  );
}

function decisionNeedsConfirmation(obligations: AuthorizedCapability['obligations']): boolean {
  return obligations.some(
    o => (o.type === 'require_confirmation' && o.mode !== 'none') || o.type === 'preview_changes' || o.type === 'human_review',
  );
}

export interface RunAgentLoopOptions {
  grantbound: Grantbound;
  coder: Subject;
  workspace: Workspace;
  state: HarnessState;
  model: LanguageModel;
  goal: string;
  maxTurns: number;
  session: SessionLog;
  secrets?: SecretManager;
  channel?: string;
  purpose?: string;
  onBehalfOf?: { id: string; type: ActorType };
  checkpoints?: CheckpointManager;
  signal?: AbortSignal;
  callbacks?: LoopCallbacks;
  hooks?: LifecycleHooks;
  initialMessages?: ChatMessage[];
  initialProvenance?: string[];
  maxConsecutiveFailures?: number;
  tokenBudget?: number;
  /** Optional threshold above which tools are deferred behind a built-in search_tools selector (e.g. 40). */
  toolDeferralThreshold?: number;
  /** Optional explicit initial active tool names when tool deferral is active. */
  initialActiveTools?: string[];
  /** Optional additional Grantbound context (static or live getter) merged into project/authorize/prepare/execute. */
  extraContext?: Record<string, unknown> | (() => Record<string, unknown>);
  /** Optional filter over projected AuthorizedCapability entries (e.g. channel capability ceilings). */
  filterCapabilities?: (cap: AuthorizedCapability) => boolean;
  /** Optional predicate forcing confirmation even when capability/policy confirmation is 'none'. */
  forceConfirmation?: (call: ToolCall, cap: AuthorizedCapability) => boolean;
  /** Optional max tool calls executed per assistant turn. */
  maxToolCallsPerTurn?: number;
  /** Optional model context window in tokens (scales compaction ceiling to 75% of window). */
  contextWindow?: number;
  /** Optional ATIF-v1.6 trajectory writer for Harbor / Harness Leaderboard exports. */
  atifWriter?: AtifTrajectoryWriter;
  /** Optional model & thinking metadata stamped onto persisted user/assistant session events. */
  modelMeta?: { modelId?: string; modelLabel?: string; thinkingLevel?: string };
  /** Optional structured attachment metadata persisted on the user SessionEvent. */
  userAttachments?: import('./context.js').MessageAttachment[];
  /** Optional inline raster images sent natively to multimodal providers on this user turn. */
  userImages?: import('./context.js').ChatMessageImage[];
  /** Optional inline documents (e.g. `application/pdf`) sent natively to multimodal providers on this user turn. */
  userDocuments?: ChatMessageDocument[];
  /** Optional augmented prompt passed to the model (e.g. with attached file context) while keeping persisted SessionEvent.text clean. */
  userPromptForModel?: string;
  /** Optional queue poller drained between tool-execution rounds to soft-steer a running turn without aborting. */
  pollSteerMessages?: () => string[] | Promise<string[]>;
  /** Optional user pricing overrides for USD cost estimation. */
  pricingOverrides?: Readonly<Record<string, ModelPricingRate>>;
}

export async function runAgentLoop(options: RunAgentLoopOptions): Promise<LoopResult & { messages?: ChatMessage[] }> {
  const {
    grantbound,
    coder,
    workspace,
    state,
    model,
    goal,
    maxTurns,
    session,
    secrets,
    channel = 'cli',
    purpose = 'coding',
    onBehalfOf,
    checkpoints,
    signal,
    callbacks,
    hooks,
    maxConsecutiveFailures = 5,
    tokenBudget,
    toolDeferralThreshold,
    extraContext,
    filterCapabilities,
    forceConfirmation,
    maxToolCallsPerTurn,
    contextWindow,
    atifWriter,
    modelMeta,
    userAttachments,
    userImages,
    userDocuments,
    userPromptForModel,
    pollSteerMessages,
    pricingOverrides,
  } = options;

  const resolveContext = (): Record<string, unknown> => {
    const extra = typeof extraContext === 'function' ? extraContext() : (extraContext ?? {});
    return {
      ...extra,
      purpose,
      channel,
      workspace: workspace.root,
      sessionId: session.id,
      provenance: [...sessionProvenance],
      onBehalfOf,
    };
  };

  const sessionProvenance = new Set<string>(options.initialProvenance ?? []);
  const promptInjectionReasons = new Set<string>();
  const provenanceKey = () => [...sessionProvenance].sort().join(',');
  const resolvedModelName = modelMeta?.modelId ?? model.modelName ?? modelMeta?.modelLabel ?? '';
  const effectiveContextWindow = contextWindow && contextWindow > 0
    ? contextWindow
    : (resolvedModelName ? getModelContextWindow(resolvedModelName, pricingOverrides) : 128_000);
  const usage: LoopUsage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, estimatedUsd: 0 };
  let totalCacheCreationTokens = 0;
  let lastContextFill: ContextFillResult = computeContextFill(0, effectiveContextWindow);
  const unlockedDeferredTools = new Set<string>(options.initialActiveTools ?? []);
  const dynamicUnlockedCaps = new Set<string>();
  const recentReads = new Map<string, { turn: number; msgIndex: number; hash: string }>();
  const deferredApprovals: DeferredApprovalCall[] = [];

  // Register approval callback so in-process subagents spawned during this session inherit human approval prompts
  let registeredApprovalCallback = false;
  if (callbacks?.onApprovalRequired) {
    let bySession = activeApprovalCallbacks.get(grantbound);
    if (!bySession) {
      bySession = new Map();
      activeApprovalCallbacks.set(grantbound, bySession);
    }
    bySession.set(session.id, callbacks.onApprovalRequired);
    registeredApprovalCallback = true;
  }

  try {
    // Re-project AuthorizedView on demand so actionTokens and obligations always reflect live policies & provenance
    const projectView = async () => {
      const pKey = provenanceKey();
      const ctx = resolveContext();
      const view = await grantbound.project({
        subject: coder,
        goal,
        context: ctx,
      });
      const visibleCaps = filterCapabilities
        ? view.capabilities.filter(cap => filterCapabilities(cap) || dynamicUnlockedCaps.has(cap.id))
        : view.capabilities;
      const byId = new Map<string, AuthorizedCapability>();
      const availableTokens = new Map<string, string>();
      for (const cap of visibleCaps) {
        byId.set(cap.id, cap);
        if (cap.actionToken) availableTokens.set(cap.id, cap.actionToken);
      }
      const allTools = visibleCaps.map(toToolSpec);
      let tools = allTools;
      if (toolDeferralThreshold && allTools.length > toolDeferralThreshold) {
        const searchTool: ToolSpec = {
          name: 'search_tools',
          description: `Search ${allTools.length} authorized capabilities by keyword to load their schemas into this turn.`,
          inputSchema: {
            type: 'object',
            required: ['query'],
            properties: {
              query: { type: 'string', description: 'Keyword or capability prefix to search.' },
              limit: { type: 'number', description: 'Max tools to load (default 15, max 30).' },
            },
          },
        };
        const activeList = allTools.filter((t, idx) => idx < Math.min(12, toolDeferralThreshold) || unlockedDeferredTools.has(t.name));
        tools = [searchTool, ...activeList];
      }
      return {
        view,
        byId,
        availableTokens,
        allTools,
        tools,
        provenanceKey: pKey,
        contextGuard: Boolean(ctx.externalInputGuardrail),
        modeKey: `${String(ctx.approvalMode ?? '')}|${Array.isArray(ctx.modeFlags) ? ctx.modeFlags.join(',') : ''}`,
        unlockedCapsCount: dynamicUnlockedCaps.size,
      };
    };

    let projectedView = await projectView();
    const ensureFreshView = async (force = false) => {
      const liveCtx = resolveContext();
      const ctxGuard = Boolean(liveCtx.externalInputGuardrail);
      const modeKey = `${String(liveCtx.approvalMode ?? '')}|${Array.isArray(liveCtx.modeFlags) ? liveCtx.modeFlags.join(',') : ''}`;
      if (
        force
        || projectedView.view.policyVersion !== grantbound.policy.version()
        || projectedView.provenanceKey !== provenanceKey()
        || projectedView.contextGuard !== ctxGuard
        || projectedView.modeKey !== modeKey
        || projectedView.unlockedCapsCount !== dynamicUnlockedCaps.size
      ) {
        projectedView = await projectView();
      }
      return projectedView;
    };
    const claimActionToken = (capId: string): string | undefined => {
      const tok = projectedView.availableTokens.get(capId);
      if (tok) projectedView.availableTokens.delete(capId);
      return tok;
    };

    const effectiveUserText = userPromptForModel ?? goal;
    const hasUserTurn = Boolean(
      effectiveUserText
      || (userImages && userImages.length > 0)
      || (userDocuments && userDocuments.length > 0)
      || (userAttachments && userAttachments.length > 0),
    );
    const userMessage: ChatMessage | undefined = hasUserTurn
      ? {
          role: 'user',
          content: effectiveUserText || 'Please inspect the attached file(s).',
          ...(userImages && userImages.length > 0 ? { images: userImages } : {}),
          ...(userDocuments && userDocuments.length > 0 ? { documents: userDocuments } : {}),
        }
      : undefined;
    const messages: ChatMessage[] = options.initialMessages
      ? [...options.initialMessages, ...(userMessage ? [userMessage] : [])]
      : [
          { role: 'system', content: buildSystemPrompt(state, workspace.root, goal, { isSubagent: coder.id.startsWith('agent:sub:') }) },
          userMessage ?? { role: 'user', content: goal },
        ];
    const sessionModelFields = modelMeta
      ? {
          ...(modelMeta.modelId ? { modelId: modelMeta.modelId } : {}),
          ...(modelMeta.modelLabel ? { modelLabel: modelMeta.modelLabel } : {}),
          ...(modelMeta.thinkingLevel ? { thinkingLevel: modelMeta.thinkingLevel } : {}),
        }
      : {};
    if (goal || (userAttachments && userAttachments.length > 0)) {
      const redactedGoal = secrets ? secrets.redactText(goal) : redactSecretPatterns(goal);
      const redactedAtifGoal = secrets ? secrets.redactText(effectiveUserText || goal) : redactSecretPatterns(effectiveUserText || goal);
      await session.append({
        kind: 'user',
        at: nowIso(),
        text: redactedGoal,
        ...(userAttachments && userAttachments.length > 0 ? { attachments: userAttachments } : {}),
        ...sessionModelFields,
      });
      atifWriter?.recordUser(redactedAtifGoal);
      if (atifWriter) await atifWriter.flush().catch(() => {});
    }

    const turnLimit = maxTurns > 0 ? maxTurns : Number.POSITIVE_INFINITY;
    const compactionMaxTokens = contextWindow && contextWindow > 0
      ? Math.max(8_000, Math.floor(contextWindow * 0.75))
      : undefined;

    let lastText = '';
    let consecutiveFailures = 0;
    let lastFailureSignature = '';
    let completedTurns = 0;

    for (let turn = 1; turn <= turnLimit; turn++) {
      completedTurns = turn;
      if (signal?.aborted) {
        await session.append({ kind: 'stop', at: nowIso(), reason: 'aborted' });
        if (atifWriter) await atifWriter.flush().catch(() => {});
        return {
          text: lastText,
          turns: turn - 1,
          stopReason: 'aborted',
          sessionId: session.id,
          usage,
          estimatedUsd: usage.estimatedUsd,
          contextFill: lastContextFill,
          provenance: [...sessionProvenance],
          messages,
        };
      }
      if (tokenBudget && usage.inputTokens + usage.outputTokens >= tokenBudget) {
        await session.append({ kind: 'stop', at: nowIso(), reason: 'budget_exceeded' });
        if (atifWriter) await atifWriter.flush().catch(() => {});
        return {
          text: lastText,
          turns: turn - 1,
          stopReason: 'budget_exceeded',
          sessionId: session.id,
          usage,
          estimatedUsd: usage.estimatedUsd,
          contextFill: lastContextFill,
          provenance: [...sessionProvenance],
          messages,
        };
      }

      // Re-project if policy version or session provenance changed
      await ensureFreshView();

      callbacks?.onTurnStart?.(turn);

      const compacted = await compactMessages(
        messages,
        compactionMaxTokens ? { maxTokens: compactionMaxTokens } : undefined,
      );
      if (compacted.compacted) {
        recentReads.clear();
        messages.splice(0, messages.length, ...compacted.messages);
        const summaryMsg = compacted.messages[2]?.content ?? '';
        await session.append({
          kind: 'compaction',
          at: nowIso(),
          droppedCount: compacted.droppedCount,
          estimatedTokens: compacted.estimatedTokens,
          summary: summaryMsg.slice(0, 1000),
        });
      } else if (compacted.messages !== messages) {
        // Stage 1 masking: only drop cached reads whose previous observation was actually masked out
        for (const [normPath, entry] of [...recentReads.entries()]) {
          const maskedMsg = compacted.messages[entry.msgIndex];
          if (!maskedMsg || maskedMsg.role !== 'tool' || maskedMsg.content.startsWith('Old tool output:')) {
            recentReads.delete(normPath);
          }
        }
      }
      const masked = compacted.messages;
      const assistant = model.stream
        ? await model.stream(masked, projectedView.tools, {
            signal,
            onTextDelta: callbacks?.onTextDelta,
            onReasoningDelta: callbacks?.onReasoningDelta,
          })
        : await model.complete(masked, projectedView.tools, signal);

      let turnEstimatedUsd = 0;
      if (assistant.usage) {
        usage.inputTokens += assistant.usage.inputTokens;
        usage.outputTokens += assistant.usage.outputTokens;
        usage.cachedTokens += assistant.usage.cachedTokens ?? 0;
        totalCacheCreationTokens += assistant.usage.cacheCreationTokens ?? 0;
        if (resolvedModelName) {
          turnEstimatedUsd = estimateUsageCost(
            resolvedModelName,
            {
              inputTokens: assistant.usage.inputTokens,
              outputTokens: assistant.usage.outputTokens,
              cacheReadTokens: assistant.usage.cachedTokens ?? 0,
              cacheCreationTokens: assistant.usage.cacheCreationTokens ?? 0,
            },
            pricingOverrides,
          ).totalUsd;
          usage.estimatedUsd = estimateUsageCost(
            resolvedModelName,
            {
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              cacheReadTokens: usage.cachedTokens,
              cacheCreationTokens: totalCacheCreationTokens,
            },
            pricingOverrides,
          ).totalUsd;
        }
      }

      const turnToolCalls =
        maxToolCallsPerTurn && assistant.toolCalls.length > maxToolCallsPerTurn
          ? assistant.toolCalls.slice(0, maxToolCallsPerTurn)
          : assistant.toolCalls;

      lastText = assistant.text;
      messages.push({
        role: 'assistant',
        content: assistant.text,
        ...(assistant.reasoning ? { reasoningContent: assistant.reasoning } : {}),
        toolCalls: turnToolCalls.length ? turnToolCalls : undefined,
      });

      const currentContextTokens = assistant.usage
        ? Math.max(estimateTokens(messages), assistant.usage.inputTokens + (assistant.usage.outputTokens ?? 0))
        : estimateTokens(messages);
      lastContextFill = computeContextFill(currentContextTokens, effectiveContextWindow);

      const reportedTurnUsage = assistant.usage
        ? {
            ...assistant.usage,
            estimatedUsd: turnEstimatedUsd,
            contextFill: lastContextFill,
          }
        : undefined;

      callbacks?.onUsage?.({
        turn,
        ...(reportedTurnUsage ? { turnUsage: reportedTurnUsage } : {}),
        totalUsage: { ...usage },
        estimatedUsd: usage.estimatedUsd,
        contextFill: lastContextFill,
      });
      callbacks?.onTurnEnd?.(turn, assistant.text, turnToolCalls.length, {
        usage: { ...usage },
        estimatedUsd: usage.estimatedUsd,
        contextFill: lastContextFill,
      });

      const scrubText = (s: string) => (secrets ? secrets.redactText(s) : redactSecretPatterns(s));
      const redactedAssistantText = scrubText(assistant.text);
      const redactedReasoning = assistant.reasoning ? scrubText(assistant.reasoning) : undefined;
      const redactedToolCalls = turnToolCalls.map(tc => ({
        ...tc,
        arguments: scrubText(tc.arguments),
      }));
      atifWriter?.recordAgentTurn({
        text: redactedAssistantText,
        reasoning: redactedReasoning,
        toolCalls: redactedToolCalls,
        usage: assistant.usage,
      });
      await session.append({
        kind: 'assistant',
        at: nowIso(),
        text: redactedAssistantText,
        ...(redactedToolCalls.length ? { toolCalls: redactedToolCalls } : {}),
        ...(reportedTurnUsage ? { usage: reportedTurnUsage } : {}),
        ...sessionModelFields,
      });

      if (turnToolCalls.length === 0) {
        if (hooks?.onStop) {
          const decision = await hooks.onStop({ turns: turn, text: lastText, workspace });
          if (decision && !decision.allowStop && turn < turnLimit) {
            const feedback = decision.feedback ?? 'Verification failed. Please fix the remaining issues before stopping.';
            messages.push({ role: 'user', content: feedback });
            await session.append({ kind: 'user', at: nowIso(), text: `[stop-hook] ${feedback}` });
            atifWriter?.recordUser(feedback);
            if (atifWriter) await atifWriter.flush().catch(() => {});
            continue;
          }
        }
        const stop: SessionEvent = { kind: 'stop', at: nowIso(), reason: 'model_halt' };
        await session.append(stop);
        if (atifWriter) await atifWriter.flush().catch(() => {});
        return {
          text: lastText,
          turns: turn,
          stopReason: 'model_halt',
          sessionId: session.id,
          usage,
          estimatedUsd: usage.estimatedUsd,
          contextFill: lastContextFill,
          provenance: [...sessionProvenance],
          messages,
        };
      }

      const parsedArgsCache = new Map<string, unknown>();
      const getParsedArgs = (call: ToolCall): unknown => {
        if (parsedArgsCache.has(call.id)) return parsedArgsCache.get(call.id);
        const parsed = parseArgs(call.arguments);
        parsedArgsCache.set(call.id, parsed);
        return parsed;
      };

      const isParallelSafeReadOnly = async (call: ToolCall): Promise<boolean> => {
        if (call.name === 'search_tools') return false;
        const cap = projectedView.byId.get(call.name);
        if (!cap || needsConfirmation(cap)) return false;
        if (forceConfirmation) {
          try {
            if (forceConfirmation(call, cap)) return false;
          } catch {
            return false;
          }
        }
        if (cap.sideEffects && cap.sideEffects.length > 0) return false;
        if (call.name === 'harness.subagent.run') return false;
        const res = grantbound.getResource(call.name);
        if (res?.provenanceTags && res.provenanceTags.length > 0) return false;
        if (res?.metadata && (res.metadata as Record<string, unknown>).trust === 'untrusted') return false;
        // Also evaluate input-conditioned obligations so a read tool with input-conditioned confirmation is never batched
        const parsed = getParsedArgs(call);
        if (parsed && typeof parsed === 'object' && '_invalid_json' in parsed) return false;
        const inputDec = await grantbound.authorize({
          subject: coder,
          operation: cap.operation,
          resource: res ?? { id: call.name },
          proposedInput: parsed,
          purpose,
          context: resolveContext(),
        });
        if (inputDec.effect !== 'allow' || decisionNeedsConfirmation(inputDec.obligations)) return false;
        return true;
      };

      const isParallelSafeSubagentRun = async (call: ToolCall): Promise<string | null> => {
        if (call.name !== 'harness.subagent.run') return null;
        const cap = projectedView.byId.get(call.name);
        if (!cap || needsConfirmation(cap)) return null;
        if (forceConfirmation) {
          try {
            if (forceConfirmation(call, cap)) return null;
          } catch {
            return null;
          }
        }
        const parsed = getParsedArgs(call);
        if (!parsed || typeof parsed !== 'object' || '_invalid_json' in parsed) return null;
        const name = typeof (parsed as Record<string, unknown>).name === 'string'
          ? ((parsed as Record<string, unknown>).name as string).trim()
          : '';
        if (!name) return null;
        const res = grantbound.getResource(call.name);
        const inputDec = await grantbound.authorize({
          subject: coder,
          operation: cap.operation,
          resource: res ?? { id: call.name },
          proposedInput: parsed,
          purpose,
          context: resolveContext(),
        });
        if (inputDec.effect !== 'allow' || decisionNeedsConfirmation(inputDec.obligations)) return null;
        return name;
      };

      const msgCountBeforeTools = messages.length;
      const fillRemainingToolResults = (startIndex: number, reasonText: string) => {
        for (let rem = startIndex; rem < turnToolCalls.length; rem++) {
          const remCall = turnToolCalls[rem]!;
          messages.push({ role: 'tool', content: reasonText, toolCallId: remCall.id });
        }
      };
      const flushAtifToolResults = async () => {
        if (!atifWriter) return;
        for (let mIdx = msgCountBeforeTools; mIdx < messages.length; mIdx++) {
          const m = messages[mIdx];
          if (m?.role === 'tool' && m.toolCallId) {
            atifWriter.recordToolResult(m.toolCallId, m.content);
          }
        }
        await atifWriter.flush().catch(() => {});
      };

      for (let i = 0; i < turnToolCalls.length; ) {
        if (signal?.aborted) {
          fillRemainingToolResults(i, 'Cancelled before execution.');
          break;
        }
        await ensureFreshView();

        // Handle built-in search_tools meta-tool when tool deferral is active
        const firstCall = turnToolCalls[i]!;
        if (firstCall.name === 'search_tools' && toolDeferralThreshold) {
          i += 1;
          const parsed = getParsedArgs(firstCall) as { query?: string; limit?: number };
          const q = String(parsed?.query ?? '').toLowerCase().trim();
          const lim = typeof parsed?.limit === 'number' && Number.isFinite(parsed.limit) ? Math.min(Math.max(1, Math.floor(parsed.limit)), 30) : 15;
          const matched = projectedView.allTools
            .filter(t => !q || t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q))
            .slice(0, lim);
          for (const m of matched) unlockedDeferredTools.add(m.name);
          projectedView = await projectView();
          const obs = JSON.stringify({ loaded: matched.map(m => ({ name: m.name, description: m.description })) }, null, 2);
          messages.push({ role: 'tool', content: obs, toolCallId: firstCall.id });
          continue;
        }

        // Refresh projectedView before each batch so mid-turn mode switches or allowlist updates apply immediately
        await ensureFreshView();

        // Group contiguous read-only calls + distinct harness.subagent.run calls to run concurrently.
        // Keep filesystem writes sequential so receipt order and checkpoint eviction/LIFO stay deterministic.
        const batch: ToolCall[] = [firstCall];
        const firstIsReadOnly = await isParallelSafeReadOnly(firstCall);
        const firstSub = firstIsReadOnly ? null : await isParallelSafeSubagentRun(firstCall);
        if (firstIsReadOnly || firstSub) {
          const seenSubagents = new Set<string>(firstSub ? [firstSub] : []);
          while (i + batch.length < turnToolCalls.length) {
            const candidate = turnToolCalls[i + batch.length]!;
            if (await isParallelSafeReadOnly(candidate)) {
              batch.push(candidate);
              continue;
            }
            const nextSub = await isParallelSafeSubagentRun(candidate);
            if (nextSub && !seenSubagents.has(nextSub)) {
              seenSubagents.add(nextSub);
              batch.push(candidate);
              continue;
            }
            break;
          }
        }
        i += batch.length;

        const msgCountBeforeBatch = messages.length;
        let batchResults: Array<{ call: ToolCall; failed: boolean; deferred?: DeferredApprovalCall }>;
        if (batch.length > 1) {
          const perCallMessages: ChatMessage[][] = batch.map(() => []);
          const outcomes = await Promise.all(
            batch.map((call, idx) =>
              dispatchTool({
                grantbound,
                coder,
                workspace,
                session,
                secrets,
                messages: perCallMessages[idx]!,
                call,
                parsedInput: getParsedArgs(call),
                channel,
                purpose,
                onBehalfOf,
                resolveContext,
                forceConfirmation,
                sessionProvenance,
                promptInjectionReasons,
                authorizedCap: projectedView.byId.get(call.name),
                actionToken: claimActionToken(call.name),
                refreshView: ensureFreshView,
                checkpoints,
                signal,
                callbacks,
                hooks,
              }),
            ),
          );
          for (const msgs of perCallMessages) messages.push(...msgs);
          batchResults = batch.map((call, idx) => ({ call, failed: outcomes[idx]!.failed, deferred: outcomes[idx]!.deferred }));
        } else {
          const call = batch[0]!;
          const outcome = await dispatchTool({
            grantbound,
            coder,
            workspace,
            session,
            secrets,
            messages,
            call,
            parsedInput: getParsedArgs(call),
            channel,
            purpose,
            onBehalfOf,
            resolveContext,
            forceConfirmation,
            sessionProvenance,
            promptInjectionReasons,
            authorizedCap: projectedView.byId.get(call.name),
            actionToken: claimActionToken(call.name),
            refreshView: ensureFreshView,
            checkpoints,
            signal,
            callbacks,
            hooks,
          });
          batchResults = [{ call, failed: outcome.failed, deferred: outcome.deferred }];
        }

        // Maintain per-session unchanged-file read deduplication cache
        for (const { call, failed } of batchResults) {
          if (
            call.name === 'workspace.bash'
            || call.name === 'workspace.exec'
            || call.name === 'harness.subagent.run'
            || call.name === 'workspace.revert'
          ) {
            recentReads.clear();
          } else if (call.name === 'workspace.write' || call.name === 'workspace.edit') {
            const parsed = getParsedArgs(call);
            const rawPath = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).path : undefined;
            if (typeof rawPath === 'string' && rawPath.trim()) {
              try {
                recentReads.delete(workspace.resolvePath(rawPath.trim()));
              } catch {
                recentReads.clear();
              }
            } else {
              recentReads.clear();
            }
          } else if (call.name === 'workspace.read' && !failed) {
            const parsed = getParsedArgs(call);
            const rawPath = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).path : undefined;
            if (typeof rawPath === 'string' && rawPath.trim()) {
              let normPath: string | undefined;
              try {
                normPath = workspace.resolvePath(rawPath.trim());
              } catch {
                normPath = undefined;
              }
              if (normPath) {
                for (let mIdx = msgCountBeforeBatch; mIdx < messages.length; mIdx++) {
                  const m = messages[mIdx];
                  if (m?.role === 'tool' && m.toolCallId === call.id) {
                    if (m.content.length > 200) {
                      const hash = createHash('sha256').update(m.content, 'utf8').digest('hex');
                      const prev = recentReads.get(normPath);
                      if (
                        prev
                        && prev.hash === hash
                        && messages[prev.msgIndex]?.role === 'tool'
                        && !messages[prev.msgIndex]!.content.startsWith('Old tool output:')
                      ) {
                        m.content = JSON.stringify({
                          path: rawPath.trim(),
                          unchangedSinceTurn: prev.turn,
                          note: 'Unchanged since earlier read; content is already in context above.',
                        });
                      } else {
                        recentReads.set(normPath, { turn, msgIndex: mIdx, hash });
                      }
                    }
                    break;
                  }
                }
              }
            }
          }
        }

        for (const { call, failed, deferred } of batchResults) {
          if (deferred) {
            deferredApprovals.push(deferred);
            continue;
          }
          if (failed) {
            const sig = `${call.name}:${call.arguments}`;
            consecutiveFailures = sig === lastFailureSignature ? consecutiveFailures + 1 : 1;
            lastFailureSignature = sig;
            if (consecutiveFailures >= maxConsecutiveFailures) {
              fillRemainingToolResults(i, `Halted by circuit breaker after repeated failures of ${call.name}.`);
              await flushAtifToolResults();
              await session.append({ kind: 'stop', at: nowIso(), reason: 'loop_circuit_breaker' });
              return {
                text: `${lastText}\n\n[Circuit breaker triggered after ${consecutiveFailures} repeated failing calls to ${call.name}]`,
                turns: turn,
                stopReason: 'loop_circuit_breaker',
                sessionId: session.id,
                usage,
                estimatedUsd: usage.estimatedUsd,
                contextFill: lastContextFill,
                provenance: [...sessionProvenance],
                messages,
              };
            }
          } else {
            consecutiveFailures = 0;
            lastFailureSignature = '';
          }
        }
      }

      // Dynamically unlock harness.artifact.read once any truncated observation creates an artifact
      if (!dynamicUnlockedCaps.has('harness.artifact.read')) {
        for (let mIdx = msgCountBeforeTools; mIdx < messages.length; mIdx++) {
          const m = messages[mIdx];
          if (m?.role === 'tool' && /\.harness[/\\]artifacts[/\\]/.test(m.content)) {
            dynamicUnlockedCaps.add('harness.artifact.read');
            break;
          }
        }
      }

      await flushAtifToolResults();

      if (deferredApprovals.length > 0) {
        await session.append({ kind: 'stop', at: nowIso(), reason: 'awaiting_approval' });
        return {
          text: lastText,
          turns: turn,
          stopReason: 'awaiting_approval',
          sessionId: session.id,
          usage,
          estimatedUsd: usage.estimatedUsd,
          contextFill: lastContextFill,
          provenance: [...sessionProvenance],
          messages,
          deferredApprovals,
        };
      }

      // Drain any soft-steer user messages queued during tool execution before the next model turn
      if (pollSteerMessages && !signal?.aborted) {
        const steered = await pollSteerMessages();
        let injectedAny = false;
        for (const rawSteer of steered ?? []) {
          const steerText = typeof rawSteer === 'string' ? rawSteer.trim() : '';
          if (!steerText) continue;
          injectedAny = true;
          messages.push({ role: 'user', content: steerText });
          await session.append({
            kind: 'user',
            at: nowIso(),
            text: steerText,
            ...sessionModelFields,
          });
          atifWriter?.recordUser(steerText);
        }
        if (injectedAny && atifWriter) {
          await atifWriter.flush().catch(() => {});
        }
      }
    }

    await session.append({ kind: 'stop', at: nowIso(), reason: 'max_turns' });
    if (atifWriter) await atifWriter.flush().catch(() => {});
    return {
      text: lastText,
      turns: completedTurns,
      stopReason: 'max_turns',
      sessionId: session.id,
      usage,
      estimatedUsd: usage.estimatedUsd,
      contextFill: lastContextFill,
      provenance: [...sessionProvenance],
      messages,
    };
  } finally {
    if (registeredApprovalCallback) {
      activeApprovalCallbacks.get(grantbound)?.delete(session.id);
    }
  }
}

async function dispatchTool(options: {
  grantbound: Grantbound;
  coder: Subject;
  workspace: Workspace;
  session: SessionLog;
  secrets?: SecretManager;
  messages: ChatMessage[];
  call: ToolCall;
  parsedInput?: unknown;
  channel: string;
  purpose: string;
  onBehalfOf?: { id: string; type: ActorType };
  resolveContext: () => Record<string, unknown>;
  forceConfirmation?: (call: ToolCall, cap: AuthorizedCapability) => boolean;
  sessionProvenance: Set<string>;
  promptInjectionReasons: Set<string>;
  authorizedCap?: AuthorizedCapability;
  actionToken?: string;
  refreshView: (force?: boolean) => Promise<{ byId: Map<string, AuthorizedCapability>; availableTokens: Map<string, string> }>;
  checkpoints?: CheckpointManager;
  signal?: AbortSignal;
  callbacks?: LoopCallbacks;
  hooks?: LifecycleHooks;
}): Promise<{ failed: boolean; deferred?: DeferredApprovalCall }> {
  const {
    grantbound,
    coder,
    session,
    secrets,
    messages,
    call,
    purpose,
    onBehalfOf,
    resolveContext,
    forceConfirmation,
    sessionProvenance,
    promptInjectionReasons,
    refreshView,
    checkpoints,
    signal,
    callbacks,
    hooks,
  } = options;
  let authorizedCap = options.authorizedCap;
  let actionToken = options.actionToken;

  callbacks?.onToolStart?.(call);

  const input = options.parsedInput !== undefined ? options.parsedInput : parseArgs(call.arguments);
  if (input && typeof input === 'object' && '_invalid_json' in input) {
    const observation = 'Malformed tool arguments. Resend valid JSON.';
    messages.push({ role: 'tool', content: observation, toolCallId: call.id });
    await session.append({ kind: 'denied', at: nowIso(), name: call.name, reason: 'malformed_json', toolCallId: call.id });
    return { failed: true };
  }

  if (hooks?.preTool) {
    const pre = await hooks.preTool(call, input);
    if (pre && !pre.allow) {
      const observation = `Blocked by pre-tool hook: ${pre.reason ?? 'policy'}`;
      messages.push({ role: 'tool', content: observation, toolCallId: call.id });
      await session.append({ kind: 'denied', at: nowIso(), name: call.name, reason: pre.reason ?? 'hook_blocked', toolCallId: call.id });
      return { failed: true };
    }
  }

  const context = resolveContext();

  // Evaluate input-conditioned obligations via authorize({ proposedInput }) so conditional confirmation policies are never skipped
  let inputConditionNeedsConfirm = false;
  let preCheckDeniedReason: string | undefined;
  if (authorizedCap) {
    const capRes = grantbound.getResource(call.name);
    const inputDecision = await grantbound.authorize({
      subject: coder,
      operation: authorizedCap.operation,
      resource: capRes ?? { id: call.name },
      proposedInput: input,
      purpose,
      context,
    });
    if (inputDecision.effect === 'deny') {
      preCheckDeniedReason = inputDecision.reasonCode;
    } else {
      inputConditionNeedsConfirm = decisionNeedsConfirmation(inputDecision.obligations);
    }
  }

  let forcedConfirm = false;
  if (authorizedCap && forceConfirmation) {
    try {
      forcedConfirm = Boolean(forceConfirmation(call, authorizedCap));
    } catch {
      forcedConfirm = true;
    }
  }
  const willNeedConfirm = Boolean(
    !preCheckDeniedReason
    && authorizedCap
    && (authorizedCap.confirmation !== 'none' || inputConditionNeedsConfirm || forcedConfirm),
  );
  if (preCheckDeniedReason) {
    callbacks?.onPolicyChecked?.(call, { effect: 'deny', requiresApproval: false, reasonCode: preCheckDeniedReason });
  } else if (authorizedCap) {
    callbacks?.onPolicyChecked?.(call, { effect: 'allow', requiresApproval: willNeedConfirm });
  }

  // Check if confirmation is required via Grantbound prepare() + human approval callback
  let confirmation: Confirmation | undefined;
  let preparedRequestId: string | undefined;

  if (willNeedConfirm && authorizedCap) {
    if (!callbacks?.onApprovalRequired) {
      if (forcedConfirm) {
        const observation = `Approval required for ${call.name}, but no approval callback is configured.`;
        messages.push({ role: 'tool', content: observation, toolCallId: call.id });
        await session.append({ kind: 'denied', at: nowIso(), name: call.name, reason: 'APPROVAL_UNAVAILABLE', toolCallId: call.id });
        return { failed: true };
      }
    } else {
      let inApprovalCallback = false;
      try {
        const policyVersionBefore = grantbound.policy.version();
        const prepared = await grantbound.prepare({
          subject: coder,
          capability: call.name,
          input,
          purpose,
          context,
        });
        const preparedNeedsConfirmation =
          authorizedCap.confirmation !== 'none'
          || forcedConfirm
          || decisionNeedsConfirmation(prepared.obligations);
        if (preparedNeedsConfirmation) {
          preparedRequestId = prepared.request.requestId;
          const reqId = prepared.request.requestId ?? call.id;
          const currentProvenance = [...sessionProvenance];
          const escalatedByPromptInjection = sessionProvenance.has(PROMPT_INJECTION_PROVENANCE);
          const hasHumanReviewObligation = prepared.obligations.some(o => o.type === 'human_review');
          const escalatedByUntrustedInput =
            escalatedByPromptInjection
            || (hasHumanReviewObligation && sessionProvenance.has('untrusted_external'));
          const injectionReasons = [...promptInjectionReasons];
          inApprovalCallback = true;
          const approval = await callbacks.onApprovalRequired({
            requestId: reqId,
            toolCallId: call.id,
            capability: authorizedCap,
            input,
            inputHash: prepared.inputHash,
            preview: prepared.preview,
            obligations: prepared.obligations,
            ...(currentProvenance.length > 0 ? { provenance: currentProvenance } : {}),
            ...(escalatedByUntrustedInput ? { escalatedByUntrustedInput: true } : {}),
            ...(escalatedByPromptInjection ? { escalatedByPromptInjection: true } : {}),
            ...(injectionReasons.length > 0 ? { promptInjectionReasons: injectionReasons } : {}),
          });
          inApprovalCallback = false;
          if (!approval.approved) {
            if (approval.deferred) {
              const observation = approval.observation ?? `Waiting for approval: ${call.name}`;
              messages.push({ role: 'tool', content: observation, toolCallId: call.id });
              await session.append({ kind: 'denied', at: nowIso(), name: call.name, reason: 'AWAITING_APPROVAL', toolCallId: call.id });
              return {
                failed: false,
                deferred: { call, requestId: reqId, inputHash: prepared.inputHash },
              };
            }
            const observation = approval.observation ?? `User denied ${call.name}: ${approval.reason ?? 'rejected'}`;
            messages.push({ role: 'tool', content: observation, toolCallId: call.id });
            await session.append({ kind: 'denied', at: nowIso(), name: call.name, reason: 'USER_DENIED', toolCallId: call.id });
            return { failed: true };
          }
          confirmation = approval.confirmation;
          // Always refresh the AuthorizedView after an approval wait (human review may span
          // concurrent view polls or token TTL), and re-bind preparedRequestId/confirmation
          // if policyVersion also changed (e.g. "Always Allow" added a new allowlist rule).
          const refreshed = await refreshView(true);
          authorizedCap = refreshed.byId.get(call.name);
          actionToken = refreshed.availableTokens.get(call.name);
          if (actionToken) refreshed.availableTokens.delete(call.name);
          if (grantbound.policy.version() !== policyVersionBefore) {
            const rePrepared = await grantbound.prepare({
              subject: coder,
              capability: call.name,
              input,
              purpose,
              context,
            });
            preparedRequestId = rePrepared.request.requestId;
            confirmation = {
              ...approval.confirmation,
              inputHash: rePrepared.inputHash,
            };
          }
        }
      } catch (err) {
        // Fail closed when forceConfirmation is active or when the approval callback itself threw;
        // otherwise fall through to executeWithResult so Grantbound records the authoritative denied receipt.
        if (forcedConfirm || inApprovalCallback) {
          const detail = err instanceof Error ? err.message : String(err);
          const observation = `Approval error for ${call.name} (failed closed): ${detail}`;
          messages.push({ role: 'tool', content: observation, toolCallId: call.id });
          await session.append({ kind: 'denied', at: nowIso(), name: call.name, reason: 'APPROVAL_ERROR', toolCallId: call.id });
          return { failed: true };
        }
      }
    }
  }

  const progressRedactor = secrets && callbacks?.onToolProgress ? secrets.createRedactor() : undefined;
  const runExecute = (tok?: string) =>
    grantbound.executeWithResult({
      requestId: preparedRequestId,
      subject: coder,
      capability: call.name,
      input,
      purpose,
      actionToken: tok,
      confirmation,
      onBehalfOf,
      signal,
      onProgress: chunk => {
        if (!callbacks?.onToolProgress) return;
        if (typeof chunk.text === 'string') {
          const redactedChunk = progressRedactor ? progressRedactor.redact(chunk.text) : redactSecretPatterns(chunk.text);
          callbacks.onToolProgress(call.id, { ...chunk, text: redactedChunk });
        } else {
          callbacks.onToolProgress(call.id, chunk);
        }
      },
      context: { ...context, toolCallId: call.id },
    });

  let { receipt, result } = await runExecute(actionToken);
  // If a cached actionToken was evicted/expired between turns before handler execution,
  // re-project once to obtain a fresh token for the live policyVersion without bypassing any checks.
  if (actionToken && receipt.status === 'denied' && receipt.decision.reasonCode === 'INVALID_ACTION_TOKEN') {
    const refreshed = await refreshView(true);
    const freshToken = refreshed.availableTokens.get(call.name);
    if (freshToken) {
      refreshed.availableTokens.delete(call.name);
      actionToken = freshToken;
      ({ receipt, result } = await runExecute(freshToken));
    }
  }

  // Bind checkpoint to receiptId so grantbound.reverse(receiptId) can restore the file
  if (receipt.status === 'succeeded' && checkpoints) {
    checkpoints.bindReceipt(receipt.decision.requestId, receipt.id);
  }

  // Propagate any provenance tags from external MCP, restricted capabilities, subagents, evaluator, or swarm board
  const provenanceBefore = sessionProvenance.size;
  const capObj = grantbound.getResource(call.name);
  let producedUntrustedOutput = false;
  if (capObj?.provenanceTags) {
    for (const tag of capObj.provenanceTags) {
      sessionProvenance.add(tag);
      if (tag === 'untrusted_external' || tag === PROMPT_INJECTION_PROVENANCE) producedUntrustedOutput = true;
    }
  }
  if (
    PROVENANCE_RETURNING_CAPABILITIES.has(call.name)
    && result
    && typeof result === 'object'
    && Array.isArray((result as { provenance?: unknown }).provenance)
  ) {
    for (const tag of (result as { provenance: unknown[] }).provenance) {
      if (typeof tag === 'string' && tag.trim()) {
        const cleanTag = tag.trim();
        sessionProvenance.add(cleanTag);
        if (cleanTag === 'untrusted_external' || cleanTag === PROMPT_INJECTION_PROVENANCE) {
          producedUntrustedOutput = true;
        }
      }
    }
  }
  // Scan raw untrusted output BEFORE fence sanitization strips BiDi overrides or closing tags
  if (producedUntrustedOutput && receipt.status === 'succeeded') {
    const rawScan = detectPromptInjectionInValue(result !== undefined ? result : receipt.resultSummary);
    if (rawScan.detected) {
      sessionProvenance.add(PROMPT_INJECTION_PROVENANCE);
      for (const reason of rawScan.reasons) {
        promptInjectionReasons.add(reason);
      }
    }
  }
  if (sessionProvenance.size > provenanceBefore && callbacks?.onProvenanceAdded) {
    await callbacks.onProvenanceAdded([...sessionProvenance]);
  }

  const scrubbedResult = redactUnknownForLog(result, secrets);
  let observation = formatObservation(receipt, scrubbedResult);
  if (hooks?.postTool && receipt.status === 'succeeded') {
    const extra = await hooks.postTool(call, receipt, scrubbedResult);
    if (extra) observation = `${observation}\n\n[post-hook]\n${extra}`;
  }
  observation = secrets ? secrets.redactText(observation) : redactSecretPatterns(observation);

  const llmObservation = producedUntrustedOutput
    ? wrapUntrustedToolOutput(observation, call.name)
    : observation;
  messages.push({ role: 'tool', content: llmObservation, toolCallId: call.id });
  callbacks?.onToolEnd?.(call, receipt, observation);

  if (receipt.status === 'denied') {
    await session.append({ kind: 'denied', at: nowIso(), name: call.name, reason: receipt.decision.reasonCode, toolCallId: call.id });
    return { failed: true };
  }
  await session.append({
    kind: 'tool',
    at: nowIso(),
    name: call.name,
    input: redactUnknownForLog(input, secrets),
    observation,
    receiptId: receipt.id,
    status: receipt.status,
    toolCallId: call.id,
  });
  return { failed: receipt.status !== 'succeeded' };
}
