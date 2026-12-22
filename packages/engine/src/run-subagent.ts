import { randomUUID } from 'node:crypto';
import type { Grantbound, DelegationGrant, Subject } from '@grantbound/core';
import type { CheckpointManager } from './checkpoints.js';
import { DEFAULT_MAX_TURNS } from './constants.js';
import type { GrantboundStore } from './grantbound-store.js';
import { installSubagentResourcePolicies } from './grants.js';
import { ensureHarnessLayout, loadHarnessState } from './harness-state.js';
import { coderSubject } from './host.js';
import { runAgentLoop, type LoopCallbacks, type LoopResult } from './loop.js';
import { createModel, type LanguageModel } from './provider.js';
import { registerMemoryResource } from './resources.js';
import { SecretManager } from './secrets.js';
import { SessionLog } from './session.js';
import { loadSubagent, subagentSubject, type SubagentSpec } from './subagent.js';
import type { Workspace } from './workspace.js';

export interface RunNamedSubagentResult extends LoopResult {
  name: string;
  subjectId: string;
  parentSessionId?: string;
  delegationIds: string[];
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
}): Promise<RunNamedSubagentResult> {
  const isEphemeral = Boolean(options.inlineSpec);
  if (!isEphemeral) {
    await ensureHarnessLayout(options.workspace);
  }
  const { spec, prompt } = options.inlineSpec ?? await loadSubagent(options.workspace, options.name);
  const sub = subagentSubject(spec.name, options.workspace.root);
  const parent = options.parentSubject ?? coderSubject(options.workspace.root);
  const ttlMs = options.ttlMs ?? 15 * 60_000;
  const childSessionId = randomUUID();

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
  const grants: DelegationGrant[] = [];
  const tempPolicyIds: string[] = [];
  try {
    for (const capId of spec.allow) {
      if (!options.grantbound.getResource(capId)) continue;
      const parentCtx = {
        purpose: 'coding',
        workspace: options.workspace.root,
        ...(options.parentSessionId ? { sessionId: options.parentSessionId } : {}),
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

      // Propagate active parent approval obligations (e.g. ask/allowlist mode) onto this specific child session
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
      }
    }

    const state = isEphemeral
      ? {
          agentsMd: await options.workspace.readText('AGENTS.md').catch(() => ''),
          prompt,
          progress: '',
          memory: undefined,
          featureList: undefined,
          skills: [],
          subagents: [],
        }
      : await loadHarnessState(options.workspace, options.store, sub.id);
    state.prompt = prompt;
    const session = new SessionLog(options.workspace, childSessionId, options.store, sub.id);
    const maxTurns = Math.max(1, Math.min(options.maxTurns ?? DEFAULT_MAX_TURNS, DEFAULT_MAX_TURNS));
    const baseModel = spec.model ? (createModel({ model: spec.model }, options.workspace.root) ?? options.model) : options.model;
    const effectiveModel = options.reasoningEffort && typeof baseModel.withReasoningEffort === 'function'
      ? baseModel.withReasoningEffort(options.reasoningEffort)
      : baseModel;
    const result = await runAgentLoop({
      grantbound: options.grantbound,
      coder: sub,
      workspace: options.workspace,
      state,
      model: effectiveModel,
      goal: options.goal,
      maxTurns,
      session,
      checkpoints: options.checkpoints,
      secrets: options.secrets ?? new SecretManager(options.workspace.root),
      onBehalfOf: { id: parent.id, type: parent.type },
      initialProvenance: options.initialProvenance,
      callbacks: options.callbacks,
      signal: options.signal,
    });
    return {
      ...result,
      name: spec.name,
      subjectId: sub.id,
      parentSessionId: options.parentSessionId,
      delegationIds: grants.map(g => g.id),
    };
  } finally {
    // Always revoke temporary delegation grants and obligation policies when subagent finishes
    for (const polId of tempPolicyIds) {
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
