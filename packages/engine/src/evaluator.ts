import type { Grantbound, Subject } from '@grantbound/core';
import type { CheckpointManager } from './checkpoints.js';
import type { GrantboundStore } from './grantbound-store.js';
import type { LifecycleHooks, LoopCallbacks } from './loop.js';
import type { LanguageModel } from './provider.js';
import { runNamedSubagent, type RunNamedSubagentResult } from './run-subagent.js';
import type { HarnessRuntime } from './runtime.js';
import type { SecretManager } from './secrets.js';
import type { Workspace } from './workspace.js';

export const EVALUATOR_NAME = 'evaluator';

const EVALUATOR_PROMPT = `You are an independent verification evaluator.
You did NOT write the code. Your job is to objectively verify whether the goal and acceptance criteria are actually met.
- Inspect modified files with workspace.read / workspace.glob / workspace.grep.
- Do not assume tests pass; inspect test results and edge cases skeptically.
- End your response with a concise verdict starting with PASS or FAIL and concrete evidence.`;

/** Run the built-in read-only Evaluator subagent ephemerally with attenuated Grantbound grants and full parent session/provenance inheritance. */
export async function runEvaluatorSubagent(options: {
  workspace: Workspace;
  grantbound: Grantbound;
  model: LanguageModel;
  store?: GrantboundStore;
  checkpoints?: CheckpointManager;
  secrets?: SecretManager;
  runtime?: HarnessRuntime;
  hooks?: LifecycleHooks;
  parentSubject?: Subject;
  parentSessionId?: string;
  initialProvenance?: string[];
  callbacks?: LoopCallbacks;
  goal: string;
  allowBash?: boolean;
  maxTurns?: number;
  signal?: AbortSignal;
}): Promise<RunNamedSubagentResult & { passed: boolean }> {
  const allow = options.allowBash
    ? ['workspace.read', 'workspace.glob', 'workspace.grep', 'workspace.bash', 'harness.features.read']
    : ['workspace.read', 'workspace.glob', 'workspace.grep', 'harness.features.read'];

  const result = await runNamedSubagent({
    workspace: options.workspace,
    name: EVALUATOR_NAME,
    goal: `Verify the following goal independently:\n${options.goal}`,
    grantbound: options.grantbound,
    model: options.model,
    store: options.store,
    checkpoints: options.checkpoints,
    secrets: options.secrets,
    runtime: options.runtime,
    hooks: options.hooks ?? options.runtime?.hooks,
    parentSubject: options.parentSubject,
    parentSessionId: options.parentSessionId,
    initialProvenance: options.initialProvenance,
    callbacks: options.callbacks,
    inlineSpec: {
      spec: {
        id: `agent:sub:${EVALUATOR_NAME}`,
        name: EVALUATOR_NAME,
        displayName: 'Independent Evaluator',
        allow,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      prompt: EVALUATOR_PROMPT,
    },
    maxTurns: options.maxTurns ?? 10,
    signal: options.signal,
  });

  const passed = /\bPASS\b/i.test(result.text) && !/\bFAIL\b/i.test(result.text.split('\n').slice(-5).join('\n'));
  return { ...result, passed };
}
