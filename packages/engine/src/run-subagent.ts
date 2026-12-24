import { randomUUID } from 'node:crypto';
import type { Grantbound, DelegationGrant, Subject } from '@grantbound/core';
import type { CheckpointManager } from './checkpoints.js';
import { DEFAULT_MAX_TURNS } from './constants.js';
import { buildSystemPrompt, type ChatMessage } from './context.js';
import type { GrantboundStore } from './grantbound-store.js';
import { installSubagentResourcePolicies, modeContextFor } from './grants.js';
import { ensureHarnessLayout, loadHarnessState } from './harness-state.js';
import { coderSubject } from './host.js';
import { runAgentLoop, type LifecycleHooks, type LoopCallbacks, type LoopResult } from './loop.js';
import { createModel, type LanguageModel } from './provider.js';
import { registerMemoryResource } from './resources.js';
import type { HarnessRuntime } from './runtime.js';
import { SecretManager } from './secrets.js';
import { SessionLog, type SessionEvent } from './session.js';
import { loadSubagent, subagentSubject, type SubagentSpec } from './subagent.js';
import { Workspace } from './workspace.js';

export const FORBIDDEN_SUBAGENT_CAPABILITIES = new Set<string>([
  'harness.subagent.create',
  'harness.subagent.run',
  'harness.subagent.status',
  'harness.subagent.cancel',
  'harness.subagent.message',
  'harness.view.emit',
  'harness.schedule.create',
  'harness.schedule.update',
  'harness.schedule.delete',
]);

export interface RunNamedSubagentResult extends LoopResult {
  name: string;
  subjectId: string;
  parentSessionId?: string;
  delegationIds: string[];
  worktreePath?: string;
  model?: string;
}

type RunAgentLoopOptionsWithSteer = Parameters<typeof runAgentLoop>[0] & {
  pollSteerMessages?: () => string[];
};

function replaySubagentSessionEvents(
  systemPrompt: string,
  events: unknown[],
): ChatMessage[] | undefined {
  if (!Array.isArray(events) || events.length === 0) return undefined;
  const history: ChatMessage[] = [{ role: 'system', content: systemPrompt }];
  let pendingAssistantParts: string[] = [];

  const flushAssistant = () => {
    if (pendingAssistantParts.length === 0) return;
    history.push({ role: 'assistant', content: pendingAssistantParts.join('\n') });
    pendingAssistantParts = [];
  };

  for (const raw of events) {
    if (!raw || typeof raw !== 'object') continue;
    const ev = raw as Partial<SessionEvent> & Record<string, unknown>;
    if (ev.kind === 'user' && typeof ev.text === 'string' && ev.text.trim()) {
      flushAssistant();
      history.push({ role: 'user', content: ev.text });
    } else if (ev.kind === 'assistant') {
      if (typeof ev.text === 'string' && ev.text.trim()) {
        pendingAssistantParts.push(ev.text);
      }
    } else if (ev.kind === 'tool' && typeof ev.name === 'string') {
      const obs = typeof ev.observation === 'string' ? ev.observation.slice(0, 600) : '';
      const status = typeof ev.status === 'string' ? ev.status : 'unknown';
      pendingAssistantParts.push(`[tool ${ev.name} (${status})]: ${obs}`);
    } else if (ev.kind === 'denied' && typeof ev.name === 'string') {
      const reason = typeof ev.reason === 'string' ? ev.reason : 'denied';
      pendingAssistantParts.push(`[denied ${ev.name}]: ${reason}`);
    } else if (ev.kind === 'compaction' && typeof ev.summary === 'string' && ev.summary.trim()) {
      flushAssistant();
      history.push({ role: 'user', content: `[Compacted history]\n${ev.summary}` });
    }
  }
  flushAssistant();

  if (history.length <= 1) return undefined;
  if (history[history.length - 1]?.role === 'user') {
    history.push({ role: 'assistant', content: '(prior turn acknowledged)' });
  }
  return history;
}

export async function runNamedSubagent(options: {
  workspace: Workspace;
  name: string;
  goal: string;
  grantbound: Grantbound;
  model: LanguageModel;
  store?: GrantboundStore;
  checkpoints?: CheckpointManager;
  secrets?: SecretManager;
  runtime?: HarnessRuntime;
  hooks?: LifecycleHooks;
  parentSubject?: Subject;
  maxTurns?: number;
  ttlMs?: number;
  parentSessionId?: string;
  initialProvenance?: string[];
  callbacks?: LoopCallbacks;
  signal?: AbortSignal;
  /** Optional ephemeral spec + prompt so 1-step inline subagents run without polluting .harness/agents/. */
  inlineSpec?: { spec: SubagentSpec; prompt: string };
  /** Optional reasoning effort tier ('low' | 'medium' | 'high') to curb subagent thinking-token overhead. */
  reasoningEffort?: string;
  /** Optional model ID/profile override (takes precedence over spec.model). */
  modelName?: string;
  /** Optional isolated git worktree root path for this subagent execution. */
  worktreePath?: string;
  /** Optional prior child session ID to resume with a follow-up prompt. */
  resumeSessionId?: string;
  /** Optional explicit child session ID (allows callers to sync live mode policies while the subagent is running). */
  childSessionId?: string;
  /** Optional soft-steering poller drained between tool rounds without aborting the run. */
  pollSteerMessages?: () => string[];
}): Promise<RunNamedSubagentResult> {
  const isEphemeral = Boolean(options.inlineSpec);
  if (!isEphemeral) {
    await ensureHarnessLayout(options.workspace);
  }
  const { spec, prompt } = options.inlineSpec ?? await loadSubagent(options.workspace, options.name);
  for (const capId of spec.allow) {
    if (FORBIDDEN_SUBAGENT_CAPABILITIES.has(capId)) {
      throw new Error(`SUBAGENT_CAPABILITY_FORBIDDEN:${capId}`);
    }
  }
  const sub = subagentSubject(spec.name, options.workspace.root);
  const parent = options.parentSubject ?? coderSubject(options.workspace.root);
  const ttlMs = options.ttlMs ?? 15 * 60_000;
  const childSessionId = options.childSessionId?.trim() || options.resumeSessionId?.trim() || randomUUID();
  const execWorkspace = options.worktreePath ? new Workspace(options.worktreePath) : options.workspace;

  let addedWorktree = false;
  if (options.worktreePath && options.runtime) {
    if (!options.runtime.allowedWorktrees) {
      options.runtime.allowedWorktrees = new Set<string>();
    }
    if (!options.runtime.allowedWorktrees.has(execWorkspace.root)) {
      options.runtime.allowedWorktrees.add(execWorkspace.root);
      addedWorktree = true;
    }
  }

  // Isolate subagent's own memory/session resources via Grantbound policies (read own only)
  const hadOwnMemoryPolicy = Boolean(options.grantbound.policy.list().some(p => p.id === `${sub.id}-own-memory`));
  const hadOwnSessionsPolicy = Boolean(options.grantbound.policy.list().some(p => p.id === `${sub.id}-own-sessions`));
  const memResId = `memory:${sub.id}`;
  const hadMemoryResource = Boolean(options.grantbound.getResource(memResId));
  installSubagentResourcePolicies(options.grantbound, sub.id);
  if (options.store) {
    registerMemoryResource(options.grantbound, options.store, sub.id);
  }

  // Delegate attenuated, time-boxed, non-redelegable capability grants from parent -> subagent
  const resolveParentMode = () =>
    options.runtime?.getApprovalMode?.(options.parentSessionId) ?? options.runtime?.approvalMode;
  const grants: DelegationGrant[] = [];
  const tempPolicyIds: string[] = [];
  try {
    for (const capId of spec.allow) {
      if (!options.grantbound.getResource(capId)) continue;
      const parentCtx = {
        purpose: 'coding',
        workspace: options.workspace.root,
        ...(options.parentSessionId ? { sessionId: options.parentSessionId } : {}),
        ...modeContextFor(resolveParentMode()),
        provenance: options.initialProvenance ?? [],
      };
      const grant = await options.grantbound.delegate({
        from: parent,
        to: sub,
        capability: capId,
        operations: ['discover', 'inspect', 'execute'],
        purpose: 'coding',
        expiresInMs: ttlMs,
        maxDepth: 0,
        context: parentCtx,
      });
      grants.push(grant);

      // Propagate active parent approval obligations (or auto-allow in turbo/autonomous) onto this specific child session
      const parentDecision = await options.grantbound.authorize({
        subject: parent,
        operation: 'execute',
        resource: { id: capId },
        purpose: 'coding',
        context: parentCtx,
      });
      if (parentDecision.obligations.length > 0) {
        const polId = `sub-mode-${sub.id}-${childSessionId}-${capId}`;
        options.grantbound.policy.replace({
          id: polId,
          effect: 'allow',
          principal: { id: sub.id },
          operation: 'execute',
          resource: { id: capId },
          conditions: [{ field: 'context.sessionId', op: 'eq', value: childSessionId }],
          obligations: parentDecision.obligations,
          priority: 20,
        });
        tempPolicyIds.push(polId);
      } else if (
        parentDecision.effect === 'allow'
        && options.parentSessionId
        && options.parentSessionId !== childSessionId
      ) {
        // Core re-evaluates parent under the child's sessionId during delegated calls; mirror parent's
        // session-level auto-allow (e.g., turbo/autonomous) onto childSessionId strictly below Priority-50 guardrails.
        const parentChildPolId = `session-mode-${parent.id}-${childSessionId}-${capId}`;
        options.grantbound.policy.replace({
          id: parentChildPolId,
          effect: 'allow',
          principal: { id: parent.id },
          operation: 'execute',
          resource: { id: capId },
          conditions: [{ field: 'context.sessionId', op: 'eq', value: childSessionId }],
          obligations: [],
          priority: 35,
        });
        tempPolicyIds.push(parentChildPolId);
      }
    }

    const state = isEphemeral
      ? {
          agentsMd: await execWorkspace.readText('AGENTS.md').catch(() => ''),
          prompt,
          progress: '',
          memory: undefined,
          featureList: undefined,
          skills: [],
          subagents: [],
        }
      : await loadHarnessState(options.workspace, options.store, sub.id);
    const worktreePromptSuffix = options.worktreePath
      ? `\n\n[Isolated Git Worktree]\nYou are executing inside an isolated git worktree at: ${options.worktreePath}\nKeep all file edits and git operations inside this worktree root.`
      : '';
    state.prompt = `${prompt}${worktreePromptSuffix}`;

    const session = new SessionLog(options.workspace, childSessionId, options.store, sub.id);
    let initialMessages: ChatMessage[] | undefined;
    if (options.resumeSessionId) {
      let priorEvents: unknown[] = [];
      if (options.store) {
        priorEvents = await options.store.readSessionRaw(sub.id, childSessionId).catch(() => []);
      }
      if (priorEvents.length === 0) {
        const loaded = await SessionLog.load(options.workspace, childSessionId).catch(() => undefined);
        if (loaded && loaded.events.length > 0) {
          priorEvents = loaded.events;
        }
      }
      if (priorEvents.length > 0) {
        const systemPrompt = buildSystemPrompt(state, execWorkspace.root, options.goal, { isSubagent: true });
        initialMessages = replaySubagentSessionEvents(systemPrompt, priorEvents);
      }
    }

    const maxTurns = Math.max(1, Math.min(options.maxTurns ?? DEFAULT_MAX_TURNS, DEFAULT_MAX_TURNS));
    const requestedModelName = options.modelName?.trim() || spec.model?.trim() || undefined;
    const baseModel = requestedModelName
      ? (createModel({ model: requestedModelName }, options.workspace.root) ?? options.model)
      : options.model;
    const effectiveModel = options.reasoningEffort && typeof baseModel.withReasoningEffort === 'function'
      ? baseModel.withReasoningEffort(options.reasoningEffort)
      : baseModel;

    const effectiveHooks = options.hooks ?? options.runtime?.hooks;
    const loopOptions: RunAgentLoopOptionsWithSteer = {
      grantbound: options.grantbound,
      coder: sub,
      workspace: execWorkspace,
      state,
      model: effectiveModel,
      goal: options.goal,
      maxTurns,
      session,
      checkpoints: options.checkpoints,
      secrets: options.secrets ?? new SecretManager(options.workspace.root),
      ...(effectiveHooks ? { hooks: effectiveHooks } : {}),
      onBehalfOf: { id: parent.id, type: parent.type },
      initialProvenance: options.initialProvenance,
      extraContext: () => modeContextFor(resolveParentMode()),
      ...(initialMessages ? { initialMessages } : {}),
      callbacks: options.callbacks,
      signal: options.signal,
      ...(options.pollSteerMessages ? { pollSteerMessages: options.pollSteerMessages } : {}),
    };
    const result = await runAgentLoop(loopOptions);
    return {
      ...result,
      name: spec.name,
      subjectId: sub.id,
      parentSessionId: options.parentSessionId,
      delegationIds: grants.map(g => g.id),
      ...(options.worktreePath ? { worktreePath: options.worktreePath } : {}),
      ...(requestedModelName ? { model: requestedModelName } : {}),
    };
  } finally {
    if (addedWorktree && options.runtime?.allowedWorktrees) {
      options.runtime.allowedWorktrees.delete(execWorkspace.root);
    }
    // Always revoke temporary delegation grants and obligation policies when subagent finishes
    const subModePrefix = `sub-mode-${sub.id}-${childSessionId}-`;
    const parentMirrorPrefix = `session-mode-${parent.id}-${childSessionId}-`;
    const idsToRemove = new Set<string>(tempPolicyIds);
    for (const pol of options.grantbound.policy.list()) {
      if (pol.id.startsWith(subModePrefix) || pol.id.startsWith(parentMirrorPrefix)) {
        idsToRemove.add(pol.id);
      }
    }
    for (const polId of idsToRemove) {
      options.grantbound.policy.remove(polId);
    }
    if (isEphemeral) {
      if (!hadOwnMemoryPolicy) options.grantbound.policy.remove(`${sub.id}-own-memory`);
      if (!hadOwnSessionsPolicy) options.grantbound.policy.remove(`${sub.id}-own-sessions`);
      if (!hadMemoryResource) options.grantbound.unregister(memResId);
    }
    for (const grant of grants) {
      await options.grantbound.revokeGrant(grant.id).catch(() => {});
    }
    await options.grantbound.flushPersistence().catch(() => {});
  }
}
