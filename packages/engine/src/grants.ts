import {
  conditions,
  previewChanges,
  requireConfirmation,
  requireHumanReview,
  type Grantbound,
  type DeclarativeCondition,
  type Operation,
} from '@grantbound/core';

export type ApprovalMode = 'autonomous' | 'ask' | 'allowlist' | 'turbo';

export const GUARDED_CAPABILITIES = [
  'workspace.write',
  'workspace.edit',
  'workspace.revert',
  'workspace.bash',
  'workspace.exec',
  'harness.subagent.create',
  'harness.subagent.run',
] as const;

export const EXTERNAL_INPUT_GUARDED_CAPABILITIES = [
  'workspace.bash',
  'workspace.exec',
  'workspace.write',
  'workspace.edit',
  'workspace.revert',
  'harness.subagent.create',
  'harness.subagent.run',
  'harness.memory.append_progress',
  'harness.memory.write_json',
  'harness.view.emit',
  'harness.audit.query',
] as const;

/** Regex denying shell chaining/substitution/redirection/newline metacharacters in allowlisted commands. */
export const SAFE_SHELL_COMMAND_NO_METACHARS_REGEX = '^[^;&|`><\\r\\n]+$';
export const SAFE_SHELL_COMMAND_NO_SUBSHELL_REGEX = '^(?!.*\\$\\()';
/** Regex denying absolute paths and parent-directory (`..`) traversal segments in allowlisted paths. */
export const SAFE_RELATIVE_PATH_REGEX = '^(?!/)(?!.*(?:^|[\\\\/])\\.\\.(?:[\\\\/]|$))';

/** Build declarative conditions for a safe `workspace.bash` command prefix rule without shell chaining metacharacters. */
export function safeCommandPrefixConditions(prefix: string): DeclarativeCondition[] {
  return [
    conditions.inputPrefix('command', prefix),
    { field: 'input.command', op: 'regex', value: SAFE_SHELL_COMMAND_NO_METACHARS_REGEX },
    { field: 'input.command', op: 'regex', value: SAFE_SHELL_COMMAND_NO_SUBSHELL_REGEX },
  ];
}

/** Build declarative conditions for a safe workspace-relative path prefix rule without `..` traversal or leading `/`. */
export function safePathPrefixConditions(prefix: string): DeclarativeCondition[] {
  return [
    conditions.inputPrefix('path', prefix),
    { field: 'input.path', op: 'regex', value: SAFE_RELATIVE_PATH_REGEX },
  ];
}

/** Register a Priority-50 system external-input guardrail for a capability (including mounted MCP tools). */
export function installExternalInputGuardrailForCapability(grantbound: Grantbound, capabilityId: string): void {
  grantbound.policy.registerSystemPolicy({
    id: `external-input-guard-${capabilityId}`,
    effect: 'escalate',
    principal: { type: 'agent' },
    operation: 'execute',
    resource: { id: capabilityId },
    conditions: [conditions.provenancePresent('untrusted_external')],
    obligations: [requireHumanReview()],
    priority: 50,
  });
}

/** Grant a subject discover/inspect/execute/delegate allow policies for a set of
 * capability ids. Deny-by-default ensures the subject gets nothing beyond
 * the ids passed here. */
export function allowCapabilitiesFor(
  grantbound: Grantbound,
  subjectId: string,
  capabilityIds: string[],
  options: { allowDelegate?: boolean; priority?: number } = {},
): void {
  const priority = options.priority ?? 10;
  const ops: Operation[] = options.allowDelegate
    ? ['discover', 'inspect', 'execute', 'delegate']
    : ['discover', 'inspect', 'execute'];
  for (const capabilityId of capabilityIds) {
    grantbound.policy.replace({
      id: `${subjectId}-cap-${capabilityId}`,
      effect: 'allow',
      principal: { id: subjectId },
      operation: ops,
      resource: { id: capabilityId },
      priority,
    });
  }
}

/** Install default Grantbound resource policies for the main coder and human owner. */
export function installDefaultResourcePolicies(grantbound: Grantbound, coderId: string, humanId = 'user:local'): void {
  // Main coder: discover/inspect/read/delegate on workspace artifacts, skills, subagents, views, and all memory/sessions
  const coderPatterns = ['artifact:file:**', 'memory:*', 'session:*', 'skill:*', 'subagent:*', 'view:*'];
  for (const pattern of coderPatterns) {
    const ops: Operation[] = pattern === 'subagent:*'
      ? ['discover', 'inspect', 'read', 'execute', 'delegate']
      : ['discover', 'inspect', 'read', 'delegate'];
    grantbound.policy.replace({
      id: `${coderId}-res-${pattern}`,
      effect: 'allow',
      principal: { id: coderId },
      operation: ops,
      resource: { id: pattern },
      priority: 10,
    });
  }

  // Human owner: full discover/inspect/read/execute/delegate on everything (system policy above maxCustomPolicyPriority)
  grantbound.policy.registerSystemPolicy({
    id: `${humanId}-owner-all`,
    effect: 'allow',
    principal: { id: humanId },
    operation: ['discover', 'inspect', 'read', 'create', 'update', 'delete', 'execute', 'share', 'delegate'],
    resource: { id: '**' },
    priority: 100,
  });

  // Information-flow external-input guardrail (`effect: 'escalate'`): if session context carries
  // untrusted external provenance, require explicit human_review before running shell, exec, file
  // mutations, memory/view writes, mounted MCP tools, or spawning subagents for ANY already-permitted agent.
  for (const capId of EXTERNAL_INPUT_GUARDED_CAPABILITIES) {
    installExternalInputGuardrailForCapability(grantbound, capId);
  }
}

/** Install least-privilege resource policies for a subagent: may read ONLY its own memory & sessions. */
export function installSubagentResourcePolicies(grantbound: Grantbound, subagentId: string): void {
  grantbound.policy.replace({
    id: `${subagentId}-own-memory`,
    effect: 'allow',
    principal: { id: subagentId },
    operation: ['discover', 'inspect', 'read'],
    resource: { id: `memory:${subagentId}` },
    priority: 10,
  });
  grantbound.policy.replace({
    id: `${subagentId}-own-sessions`,
    effect: 'allow',
    principal: { id: subagentId },
    operation: ['discover', 'inspect', 'read'],
    resource: { id: `session:${subagentId}:*` },
    priority: 10,
  });
}

/** Express workspace-default approval mode purely as Grantbound policies + obligations (no ad-hoc bypasses). */
export function applyApprovalMode(grantbound: Grantbound, mode: ApprovalMode, subjectId = 'agent:coder'): void {
  // Clear prior mode policies
  for (const capId of GUARDED_CAPABILITIES) {
    grantbound.policy.remove(`mode-${subjectId}-${capId}`);
    grantbound.policy.remove(`mode-turbo-${subjectId}-${capId}`);
  }
  grantbound.policy.remove(`mode-turbo-${subjectId}`);

  if (mode === 'ask' || mode === 'allowlist') {
    for (const capId of GUARDED_CAPABILITIES) {
      grantbound.policy.replace({
        id: `mode-${subjectId}-${capId}`,
        effect: 'allow',
        principal: { id: subjectId },
        operation: 'execute',
        resource: { id: capId },
        obligations: capId === 'workspace.write' || capId === 'workspace.edit'
          ? [previewChanges(), requireConfirmation('preview')]
          : [requireConfirmation('explicit')],
        priority: 20,
      });
    }
  } else if (mode === 'turbo') {
    // Workspace-default turbo allow without confirmation obligations, strictly scoped to GUARDED_CAPABILITIES
    // (never `**`, so unauthorized/restricted capabilities remain denied). Priority 20 matches workspace ask/allowlist
    // so per-chat ask (28) and allowlist (22) modes always override workspace turbo, and stays below priority-50 guardrails.
    for (const capId of GUARDED_CAPABILITIES) {
      grantbound.policy.replace({
        id: `mode-turbo-${subjectId}-${capId}`,
        effect: 'allow',
        principal: { id: subjectId },
        operation: 'execute',
        resource: { id: capId },
        obligations: [],
        priority: 20,
      });
    }
  }
  // 'autonomous' relies on the base priority-10 allow policies with no confirmation obligations
}

/** Remove all per-session approval mode policies for a given chat sessionId. */
export function clearSessionApprovalMode(
  grantbound: Grantbound,
  sessionId: string,
  subjectId = 'agent:coder',
): void {
  const prefix = `session-mode-${subjectId}-${sessionId}-`;
  for (const pol of grantbound.policy.list()) {
    if (pol.id.startsWith(prefix)) {
      grantbound.policy.remove(pol.id);
    }
  }
}

/**
 * Express a per-chat approval mode purely as declarative Grantbound policies conditioned on
 * `context.sessionId === sessionId`, strictly below the priority-50 external-input guardrail.
 *
 * Priority hierarchy (all < 50 external-input guardrail):
 * - 10: base capability allow (and workspace `autonomous` mode)
 * - 20: workspace default mode (`ask`, `allowlist`, `turbo`)
 * - 22: per-chat `allowlist` mode (asks unless matched by workspace allowlist [25] or chat allowlist [26])
 * - 25: persisted workspace allowlist rules
 * - 26: per-chat allowlist rules
 * - 28: per-chat `ask` mode (asks on every guarded capability, even if on allowlist)
 * - 32: per-chat `turbo` mode (auto-allows GUARDED_CAPABILITIES only)
 * - 35: per-chat `autonomous` mode (auto-allows all already-granted capabilities for subjectId)
 * - 50: external-input guardrail (always escalates shell/exec/write/edit/revert/subagent to human_review)
 */
export function applySessionApprovalMode(
  grantbound: Grantbound,
  sessionId: string,
  mode: ApprovalMode,
  subjectId = 'agent:coder',
): void {
  clearSessionApprovalMode(grantbound, sessionId, subjectId);
  const sessionCond: DeclarativeCondition = { field: 'context.sessionId', op: 'eq', value: sessionId };

  if (mode === 'ask' || mode === 'allowlist') {
    const priority = mode === 'ask' ? 28 : 22;
    for (const capId of GUARDED_CAPABILITIES) {
      grantbound.policy.replace({
        id: `session-mode-${subjectId}-${sessionId}-${capId}`,
        effect: 'allow',
        principal: { id: subjectId },
        operation: 'execute',
        resource: { id: capId },
        conditions: [sessionCond],
        obligations: capId === 'workspace.write' || capId === 'workspace.edit'
          ? [previewChanges(), requireConfirmation('preview')]
          : [requireConfirmation('explicit')],
        priority,
      });
    }
  } else if (mode === 'turbo') {
    for (const capId of GUARDED_CAPABILITIES) {
      grantbound.policy.replace({
        id: `session-mode-${subjectId}-${sessionId}-${capId}`,
        effect: 'allow',
        principal: { id: subjectId },
        operation: 'execute',
        resource: { id: capId },
        conditions: [sessionCond],
        obligations: [],
        priority: 32,
      });
    }
  } else if (mode === 'autonomous') {
    // Scope strictly to capabilities already granted to subjectId (never '**')
    const basePrefix = `${subjectId}-cap-`;
    const grantedCaps = new Set<string>(GUARDED_CAPABILITIES);
    for (const pol of grantbound.policy.list()) {
      if (pol.id.startsWith(basePrefix) && pol.effect === 'allow') {
        grantedCaps.add(pol.resource.id);
      }
    }
    for (const capId of grantedCaps) {
      grantbound.policy.replace({
        id: `session-mode-${subjectId}-${sessionId}-${capId}`,
        effect: 'allow',
        principal: { id: subjectId },
        operation: 'execute',
        resource: { id: capId },
        conditions: [sessionCond],
        obligations: [],
        priority: 35,
      });
    }
  }
}

/** Add a declarative Grantbound allowlist rule (e.g. always allow `workspace.write` or `workspace.bash` with prefix `npm test`). */
export function addAllowlistRule(
  grantbound: Grantbound,
  options: {
    id: string;
    subjectId?: string;
    capabilityId: string;
    condition?: DeclarativeCondition;
    conditions?: DeclarativeCondition[];
    sessionId?: string;
    priority?: number;
  },
): void {
  const ruleConditions: DeclarativeCondition[] = [];
  if (options.condition) ruleConditions.push(options.condition);
  if (options.conditions) ruleConditions.push(...options.conditions);

  // Enforce metacharacter & traversal guards whenever prefix rules are installed on command/path inputs
  const hasCmdPrefix = ruleConditions.some(c => c.field === 'input.command' && c.op === 'prefix');
  if (hasCmdPrefix) {
    if (!ruleConditions.some(c => c.field === 'input.command' && c.op === 'regex' && c.value === SAFE_SHELL_COMMAND_NO_METACHARS_REGEX)) {
      ruleConditions.push({ field: 'input.command', op: 'regex', value: SAFE_SHELL_COMMAND_NO_METACHARS_REGEX });
    }
    if (!ruleConditions.some(c => c.field === 'input.command' && c.op === 'regex' && c.value === SAFE_SHELL_COMMAND_NO_SUBSHELL_REGEX)) {
      ruleConditions.push({ field: 'input.command', op: 'regex', value: SAFE_SHELL_COMMAND_NO_SUBSHELL_REGEX });
    }
  }
  const hasPathPrefix = ruleConditions.some(c => c.field === 'input.path' && c.op === 'prefix');
  if (hasPathPrefix) {
    if (!ruleConditions.some(c => c.field === 'input.path' && c.op === 'regex' && c.value === SAFE_RELATIVE_PATH_REGEX)) {
      ruleConditions.push({ field: 'input.path', op: 'regex', value: SAFE_RELATIVE_PATH_REGEX });
    }
  }

  if (options.sessionId) {
    ruleConditions.push({ field: 'context.sessionId', op: 'eq', value: options.sessionId });
  }
  grantbound.policy.replace({
    id: options.id,
    effect: 'allow',
    principal: { id: options.subjectId ?? 'agent:coder' },
    operation: 'execute',
    resource: { id: options.capabilityId },
    conditions: ruleConditions,
    obligations: [],
    priority: options.priority ?? (options.sessionId ? 26 : 25),
  });
}
